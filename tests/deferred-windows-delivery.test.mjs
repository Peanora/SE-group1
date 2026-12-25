import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { createWorkflowEngine } from '../lib/agentic/workflow-engine.mjs';
import { executeBrownfieldNode } from '../lib/agentic/workflow/brownfield-nodes.mjs';
import { advanceAutoReworkRound, executeBrownfieldStateMachine, resolveAutoReworkPlan } from '../lib/agentic/workflow/brownfield-runner.mjs';
import { runtimeEvidence } from '../lib/agentic/workflow/brownfield-verification.mjs';
import { goalCheckpoint } from '../lib/agentic/workflow/director.mjs';
import { assertReleasePrerequisites } from '../lib/agentic/workflow/node-registry.mjs';
import { supervisorArtifacts } from '../lib/agentic/workflow/supervisor-observations.mjs';
import { createCheckpoint, provisionWorktree, removeWorktree } from '../lib/runtime/git-worktree.mjs';
import { windowsFault } from '../lib/runtime/unity-windows.mjs';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function createUnityFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf-defer-e2e-'));
  const repoDir = path.join(root, 'repo');
  const wtRoot = path.join(root, 'worktrees');
  const dataDir = path.join(root, 'data');
  await Promise.all([mkdir(repoDir, { recursive: true }), mkdir(wtRoot, { recursive: true }), mkdir(dataDir, { recursive: true })]);
  git(repoDir, 'init', '-b', 'main');
  git(repoDir, 'config', 'user.name', 'QA');
  git(repoDir, 'config', 'user.email', 'qa@local.invalid');
  await mkdir(path.join(repoDir, '.taskflow'), { recursive: true });
  await mkdir(path.join(repoDir, 'Assets', 'Scripts'), { recursive: true });
  await mkdir(path.join(repoDir, 'scripts'), { recursive: true });
  await writeFile(path.join(repoDir, 'scripts', 'verify.mjs'), [
    'import { execFileSync } from "node:child_process";',
    'import { mkdirSync, writeFileSync } from "node:fs";',
    'const commitSha = process.env.TASKFLOW_CANDIDATE_COMMIT || execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();',
    'const executionId = process.env.TASKFLOW_EXECUTION_ID || "exec-script";',
    'mkdirSync("visual-qa", { recursive: true });',
    'writeFileSync("visual-qa/runtime-proof.json", JSON.stringify({',
    '  schemaVersion: 1, runtime: "unity", target: "windows", commitSha, executionId,',
    '  flows: [{ id: "EXP-01", ok: true, after: { ready: 1 } }],',
    '  blockingIssues: ["缺少成功的 Windows x64 构建", "缺少本次构建的冷启动证据"], ok: false,',
    '}, null, 2));',
    'console.log(`Unity.exe -batchmode -nographics TASKFLOW_EXECUTION_ID=${executionId} PlayMode PASS`);',
  ].join('\n') + '\n');
  await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({
    name: 'unity-defer-fixture',
    version: '1.0.0',
    scripts: { test: 'node scripts/verify.mjs' },
  }, null, 2));
  await writeFile(path.join(repoDir, '.taskflow', 'project.json'), JSON.stringify({
    archetype: 'unity-game',
    runtimeProof: {
      required: true,
      requirePlayerExperience: false,
      runtime: 'unity',
      target: 'windows',
      requiredFlowIds: ['EXP-01'],
      report: 'visual-qa/runtime-proof.json',
    },
  }, null, 2));
  await writeFile(path.join(repoDir, 'Assets', 'Scripts', 'Main.cs'), 'public class Main {}\n');
  git(repoDir, 'add', '-A');
  git(repoDir, 'commit', '-m', 'chore: init');
  const baseCommit = git(repoDir, 'rev-parse', 'HEAD');
  const wt = await provisionWorktree({ repoPath: repoDir, worktreesRoot: wtRoot, runId: 'run-defer', baseCommit });
  await writeFile(path.join(wt.worktreePath, 'Assets', 'Scripts', 'Main.cs'), 'public class Main { public int Ready = 1; }\n');
  const cp = await createCheckpoint({ worktreePath: wt.worktreePath, runId: 'run-defer', nodeId: 'coding', message: 'feat: ready' });
  t.after(async () => {
    await removeWorktree({ repoPath: repoDir, worktreePath: wt.worktreePath, keepBranch: false, branchName: wt.branchName }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  return { root, repoDir, wtRoot, dataDir, baseCommit, wt, head: cp.commitSha };
}

function makeDeferredGraph(projectId, repoDir, baseCommit) {
  const graph = createDefaultWorkflowGraphDraft({ projectId, executionMode: 'brownfield', targetRepoPath: repoDir, sourceCommit: baseCommit });
  for (const id of ['meeting', 'spec', 'planning', 'design_review', 'e2e_test']) {
    graph.nodes.find(n => n.id === id).enabled = false;
  }
  graph.nodes.find(n => n.id === 'coding').dependsOn = ['intake'];
  graph.nodes.find(n => n.id === 'api_test').dependsOn = ['coding'];
  graph.nodes.find(n => n.id === 'review').dependsOn = ['api_test'];
  graph.nodes.find(n => n.id === 'release').dependsOn = ['review'];
  return graph;
}

function makeMockBuild(calls) {
  const hash = createHash('sha256').update('ok').digest('hex');
  return async ({ parent, commit, executionId, onProgress }) => {
    calls.push({ commit, executionId });
    onProgress?.(`building ${calls.length}`);
    const dir = path.join(parent, `build-${calls.length}`);
    await mkdir(path.join(dir, 'Windows', 'Game_Data'), { recursive: true });
    for (const file of ['Windows.zip', 'first-frame.png', 'Windows/Game.exe', 'Windows/UnityPlayer.dll', 'Windows/Game_Data/globalgamemanagers']) {
      await writeFile(path.join(dir, file), 'ok');
    }
    return {
      dir,
      commit,
      executionId,
      pid: 4242,
      exeSha256: hash,
      archiveSha256: hash,
      frameSha256: hash,
      smoke: 'window-rendered',
      version: '6000.6.5f1',
    };
  };
}

function makeReviewLlm() {
  return () => ({
    async chat({ purpose }) {
      return {
        content: JSON.stringify({
          verdict: 'pass',
          summary: 'Clean candidate verified.',
          checklist: [{ item: 'tests', status: 'pass', note: 'ok' }],
          issues: [],
        }),
        receipt: { role: 'review', purpose, model: 'mock-review', finishReason: 'stop', inputTokens: 10, outputTokens: 10, usageKnown: true, durationMs: 1, error: null },
      };
    },
  });
}

function makeRunStore(project, dataDir) {
  const checkpoints = new Map();
  let cpSeq = 0;
  return {
    directory: dataDir,
    get(pid) {
      if (pid !== project.id) throw new Error('missing project');
      return project;
    },
    getRun(pid, rid) {
      const run = project.runs.find(item => item.id === rid);
      if (pid !== project.id || !run) throw new Error('missing run');
      return { project, run };
    },
    async save() {},
    recordCheckpoint(rid, cp) {
      const list = checkpoints.get(rid) || [];
      cpSeq += 1;
      const saved = { id: cp.id || `cp-${cpSeq}`, ...cp };
      list.push(saved);
      checkpoints.set(rid, list);
      return saved;
    },
    getCheckpoint(rid, cid) {
      const found = (checkpoints.get(rid) || []).find(item => item.id === cid);
      if (!found) throw new Error('missing checkpoint');
      return found;
    },
    recordNodeAttempt() {},
    appendAuditEvent() {},
  };
}

async function writeCandidateProof(worktreePath, commitSha, executionId) {
  await mkdir(path.join(worktreePath, 'visual-qa'), { recursive: true });
  await writeFile(path.join(worktreePath, 'visual-qa', 'runtime-proof.json'), JSON.stringify({
    schemaVersion: 1,
    runtime: 'unity',
    target: 'windows',
    commitSha,
    executionId,
    flows: [{ id: 'EXP-01', ok: true, after: { ready: 1 } }],
    blockingIssues: ['缺少成功的 Windows x64 构建', '缺少本次构建的冷启动证据'],
    ok: false,
  }, null, 2));
}

function makeDeferredContext(fixture, { executionIdRef, buildCalls, buildImpl = null }) {
  const manifest = {
    archetype: 'unity-game',
    runtimeProof: { required: true, requirePlayerExperience: false, runtime: 'unity', target: 'windows', requiredFlowIds: ['EXP-01'], report: 'visual-qa/runtime-proof.json' },
  };
  const graph = makeDeferredGraph('p-defer', fixture.repoDir, fixture.baseCommit);
  const tracer = createPipelineTracer();
  tracer.finishNode('intake', { status: 'passed', summary: 'ok' });
  tracer.finishNode('coding', { status: 'passed', summary: 'ok' });
  const bf = {
    ok: true,
    worktreePath: fixture.wt.worktreePath,
    branchName: fixture.wt.branchName,
    baseCommitSha: fixture.baseCommit,
    headCommitSha: fixture.head,
    diff: { changedFiles: ['Assets/Scripts/Main.cs'], statSummary: '1 file', patch: '+Ready = 1' },
  };
  const state = {
    unityBootstrap: true,
    repositoryProfile: { engine: 'unity', productKind: 'interactive_game' },
    onboarding: { manifest },
    brownfield: bf,
  };
  const run = {
    id: 'run-defer',
    projectId: 'p-defer',
    executionMode: 'brownfield',
    workflowGraph: graph,
    targetRepoPath: fixture.repoDir,
    worktreePath: fixture.wt.worktreePath,
    gitBranch: fixture.wt.branchName,
    baseCommitSha: fixture.baseCommit,
    projectManifest: manifest,
    nodeTraces: tracer.snapshot(),
    artifacts: [],
    brownfieldState: state,
    controlMetrics: { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 },
  };
  const project = { id: 'p-defer', name: 'Unity Defer', source: { content: '交付 Windows x64 独立程序' }, updatedAt: new Date().toISOString(), runs: [run] };
  const store = makeRunStore(project, fixture.dataDir);
  const ctx = {
    projectId: project.id,
    runId: run.id,
    project,
    run,
    graph,
    state,
    requirements: project.source.content,
    tracer,
    ac: new AbortController(),
    receipts: [],
    store,
    emitSse() {},
    resolveLlm: makeReviewLlm(),
    worktreesRoot: fixture.wtRoot,
    buildWindowsPlayer: buildImpl || makeMockBuild(buildCalls),
    runRepoVerify: async worktreePath => {
      const execId = executionIdRef.current;
      await writeCandidateProof(worktreePath, fixture.head, execId);
      return { ok: true, exitCode: 0, actualExecuted: true, command: 'npm test', durationMs: 10, stdout: 'PlayMode PASS', stderr: '', executionId: execId };
    },
  };
  return { ctx, run, project, store, tracer, state, bf };
}

test('deferred Windows build runs 0 times in api_test/review and exactly once in release, then supports same-commit retest with new executionId', async t => {
  const fixture = await createUnityFixture(t);
  const buildCalls = [];
  const executionIdRef = { current: 'exec-1' };
  const { ctx, run, tracer, state, bf } = makeDeferredContext(fixture, { executionIdRef, buildCalls });

  // 1) api_test passes with candidate-stage deferred Windows proof (0 builds)
  await executeBrownfieldNode('api_test', {}, ctx);
  assert.equal(buildCalls.length, 0);
  assert.equal(bf.runtimeProof.ok, true);
  assert.equal(bf.runtimeProof.pendingWindowsDelivery, true);

  // 2) review passes while Windows build is still deferred (0 builds)
  await executeBrownfieldNode('review', {}, ctx);
  assert.equal(buildCalls.length, 0);
  assert.equal(state.review.verdict, 'pass');

  // 3) release executes Windows build ONCE, merges delivery proof, and passes strict release prerequisites
  await executeBrownfieldNode('release', {}, ctx);
  assert.equal(buildCalls.length, 1);
  assert.equal(buildCalls[0].executionId, 'exec-1');
  assert.equal(bf.windowsReceipt.commitSha, fixture.head);
  assert.equal(bf.windowsReceipt.executionId, 'exec-1');
  assert.equal(bf.runtimeProof.status, 'passed');
  assert.equal(bf.runtimeProof.ok, true);
  assert.ok(tracer.listArtifacts().some(a => a.name === 'RELEASE-RECEIPT.json'));
  const releasedSnapshot = { ...run, nodeTraces: tracer.snapshot(), artifacts: tracer.listArtifacts(), brownfieldState: state };
  assert.equal(assertReleasePrerequisites(releasedSnapshot).ok, true);

  // 4) Same commit retest with a NEW executionId must NOT reuse stale exec-1 Windows delivery in review or goal_checkpoint
  executionIdRef.current = 'exec-2';
  ctx.startFromNodeId = 'api_test';
  await executeBrownfieldNode('api_test', {}, ctx);
  assert.equal(buildCalls.length, 1);
  assert.equal(bf.testResult.executionId, 'exec-2');
  assert.equal(bf.windowsReceipt, undefined);

  await executeBrownfieldNode('review', {}, ctx);
  assert.equal(buildCalls.length, 1);
  assert.equal(state.review.verdict, 'pass');

  // Verify director goal_checkpoint AND supervisorArtifacts both treat exec-1 windowsPlayer as stale for exec-2
  const supArtifacts = supervisorArtifacts({ state }, { commit: fixture.head });
  assert.equal(supArtifacts.windowsPlayer.status, 'stale');

  let capturedInput = null;
  const directorCtx = {
    ...ctx,
    run: { ...run, dispatchPolicy: 'supervisor-v1' },
    state: {
      ...state,
      supervisorMemory: { revisit: 'review' },
      directorRounds: { preCoding: 0, postCoding: 0 },
    },
    guardedResolveLlm: () => ({
      async chat({ messages }) {
        capturedInput = JSON.parse(messages[1].content);
        return {
          content: JSON.stringify({ action: 'release', reason: 'review passed and Windows delivery deferred to release' }),
          receipt: { role: 'planning', purpose: 'director_next', model: 'mock', inputTokens: 10, outputTokens: 10, usageKnown: true, durationMs: 1 },
        };
      },
    }),
  };
  const goalAction = await goalCheckpoint(directorCtx);
  assert.equal(goalAction, 'release');
  assert.equal(capturedInput.failure.windowsPlayerDeferredToRelease, true);
  assert.equal(capturedInput.failure.windowsPlayer, undefined);

  // 5) Deleting executionId from runtime-proof.json AFTER review passes MUST fail delivery in release
  const proofPath = path.join(fixture.wt.worktreePath, 'visual-qa', 'runtime-proof.json');
  const rawProof = JSON.parse(await readFile(proofPath, 'utf8'));
  delete rawProof.executionId;
  await writeFile(proofPath, JSON.stringify(rawProof, null, 2));
  await assert.rejects(executeBrownfieldNode('release', {}, ctx), err => err?.code === 'runtime_proof_failed' && err?.faultOwner === 'candidate');

  // 6) Restoring executionId lets release rebuild/pass for exec-2 cleanly, and missing platform receipt is attributed to 'evidence' (not 'candidate')
  await writeCandidateProof(fixture.wt.worktreePath, fixture.head, 'exec-2');
  bf.ok = true;
  delete bf.windowsReceipt;
  const missingReceiptEval = runtimeEvidence(run, bf, null, bf.testResult, false);
  assert.equal(missingReceiptEval.ok, false);
  assert.equal(missingReceiptEval.failureSource, 'evidence');
  await executeBrownfieldNode('release', {}, ctx);
  assert.equal(buildCalls.length, 2);
  assert.equal(buildCalls[1].executionId, 'exec-2');
  assert.equal(bf.windowsReceipt.executionId, 'exec-2');
  assert.equal(supervisorArtifacts({ state }, { commit: fixture.head }).windowsPlayer.status, 'current');
});

test('release failure routing distinguishes candidate faults from host faults and allows direct retry of release after host recovery', async t => {
  const fixture = await createUnityFixture(t);
  const buildCalls = [];
  const executionIdRef = { current: 'exec-host' };
  let failHostOnce = true;
  const flakyBuild = makeMockBuild(buildCalls);
  const { ctx, run, project, store, tracer, state, bf } = makeDeferredContext(fixture, {
    executionIdRef,
    buildCalls,
    buildImpl: async opts => {
      if (failHostOnce) {
        failHostOnce = false;
        throw windowsFault(new Error('Unity editor host temporarily locked'), 'unity_editor_missing');
      }
      return flakyBuild(opts);
    },
  });

  await executeBrownfieldNode('api_test', {}, ctx);
  // Seed prior passing testResult stdout with harness tokens to prove release candidate faults aren't misclassified as platform_harness_gap
  bf.testResult.stdout = 'Unity.exe -batchmode -nographics TASKFLOW_EXECUTION_ID=exec-host PlayMode PASS';
  await executeBrownfieldNode('review', {}, ctx);

  // A) Host failure in release: does NOT route to coding, keeps bf.ok === true, and retryNode(release) succeeds after host recovers!
  await assert.rejects(executeBrownfieldNode('release', {}, ctx), err => err?.code === 'unity_editor_missing' && err?.faultOwner === 'host');
  assert.equal(bf.ok, true);
  const hostPlan = await resolveAutoReworkPlan(ctx, 'release', [['coding', 'api_test', 'review', 'release']], windowsFault(new Error('host locked'), 'unity_editor_missing'), { postCoding: 0 }, { preCoding: 1, postCoding: 3 });
  assert.equal(hostPlan, null);

  run.nodeTraces = tracer.snapshot();
  run.artifacts = tracer.listArtifacts();
  run.status = 'failed';
  // Also delete cached deliveryStrategy to verify controls.mjs resolves from project requirements without mutating state
  delete state.deliveryStrategy;
  delete bf.deliveryStrategy;

  const engine = createWorkflowEngine({
    store,
    worktreesRoot: fixture.wtRoot,
    resolveLlm: makeReviewLlm(),
    buildWindowsPlayer: flakyBuild,
  });
  const retried = await engine.retryNode(project.id, run.id, { nodeId: 'release', awaitCompletion: true });
  assert.equal(retried.status, 'completed');
  assert.equal(buildCalls.length, 1);
  assert.equal(retried.brownfieldState.brownfield.windowsReceipt.executionId, 'exec-host');

  // B) Candidate defect in release: routes release -> coding even with -nographics/TASKFLOW_EXECUTION_ID in prior testResult stdout
  const candidateErr = windowsFault(new Error('Player runtime exception: NullReferenceException in Main.cs'), 'player_runtime_exception');
  assert.equal(candidateErr.faultOwner, 'candidate');
  const candPlan = await resolveAutoReworkPlan(ctx, 'release', [['coding', 'api_test', 'review', 'release']], candidateErr, { postCoding: 0 }, { preCoding: 1, postCoding: 3 });
  assert.equal(candPlan?.targetNodeId, 'coding');
  const counts = { preCoding: 0, postCoding: 0 };
  const failureTrack = { pre_coding: { total: 0, same: 0 }, post_coding: { total: 0, same: 0 } };
  advanceAutoReworkRound(ctx, candPlan, 'release', candidateErr, counts, failureTrack);
  assert.equal(counts.postCoding, 1);
  assert.equal(ctx.startFromNodeId, 'coding');
  assert.equal(state.reworkFailures.at(-1).attribution, 'candidate_code_defect');

  // When release throws a candidate fault directly on a fresh build, bf.ok flips to false and blocks blind retryNode(release)
  state.windowsPlayer = null;
  delete bf.windowsReceipt;
  const candFailCtx = { ...ctx, buildWindowsPlayer: async () => { throw candidateErr; } };
  await assert.rejects(executeBrownfieldNode('release', {}, candFailCtx), err => err?.faultOwner === 'candidate');
  assert.equal(bf.ok, false);
  run.nodeTraces = tracer.snapshot();
  run.status = 'failed';
  await assert.rejects(engine.retryNode(project.id, run.id, { nodeId: 'release' }), err => err?.status === 409);
});

test('mergeBranch rejects tampered or deleted Windows delivery files and succeeds once intact', async t => {
  const fixture = await createUnityFixture(t);
  const buildCalls = [];
  const executionIdRef = { current: 'exec-merge' };
  const { ctx, run, project, store, tracer, state } = makeDeferredContext(fixture, { executionIdRef, buildCalls });

  await executeBrownfieldNode('api_test', {}, ctx);
  await executeBrownfieldNode('review', {}, ctx);
  await executeBrownfieldNode('release', {}, ctx);
  run.nodeTraces = tracer.snapshot();
  run.artifacts = tracer.listArtifacts();
  run.status = 'completed';

  const mergeCalls = [];
  const engine = createWorkflowEngine({
    store,
    worktreesRoot: fixture.wtRoot,
    resolveLlm: makeReviewLlm(),
    mergeWorktreeBranch: async opts => {
      mergeCalls.push(opts);
      return { merged: true, mergeCommitSha: 'e'.repeat(40), targetBranch: 'main', branchName: opts.branchName };
    },
  });

  // Tamper Windows.zip -> mergeBranch must block with 409
  const zipPath = path.join(state.windowsPlayer.dir, 'Windows.zip');
  await writeFile(zipPath, 'tampered');
  await assert.rejects(engine.mergeBranch(project.id, run.id), err => err?.status === 409 && /Windows 交付文件校验失败/u.test(err.message));

  // Restore Windows.zip, delete first-frame.png -> mergeBranch must still block with 409
  await writeFile(zipPath, 'ok');
  const framePath = path.join(state.windowsPlayer.dir, 'first-frame.png');
  await rm(framePath);
  await assert.rejects(engine.mergeBranch(project.id, run.id), err => err?.status === 409 && /Windows 交付文件校验失败/u.test(err.message));

  // Restore first-frame.png, tamper Windows/Game.exe -> mergeBranch must block with 409
  await writeFile(framePath, 'ok');
  const exePath = path.join(state.windowsPlayer.dir, 'Windows', 'Game.exe');
  await writeFile(exePath, 'tampered-exe');
  await assert.rejects(engine.mergeBranch(project.id, run.id), err => err?.status === 409 && /Windows 交付文件校验失败/u.test(err.message));

  // Restore Game.exe + persist/reload project JSON round-trip from disk before strict prerequisites & mergeBranch
  await writeFile(exePath, 'ok');
  const persistedPath = path.join(fixture.dataDir, 'persisted-run.json');
  await writeFile(persistedPath, JSON.stringify(project));
  const reloadedProject = JSON.parse(await readFile(persistedPath, 'utf8'));
  const reloadedRun = reloadedProject.runs[0];
  assert.equal(assertReleasePrerequisites(reloadedRun).ok, true);
  const reloadedStore = makeRunStore(reloadedProject, fixture.dataDir);
  const reloadedEngine = createWorkflowEngine({
    store: reloadedStore,
    worktreesRoot: fixture.wtRoot,
    resolveLlm: makeReviewLlm(),
    mergeWorktreeBranch: async opts => {
      mergeCalls.push(opts);
      return { merged: true, mergeCommitSha: 'e'.repeat(40), targetBranch: 'main', branchName: opts.branchName };
    },
  });
  const merged = await reloadedEngine.mergeBranch(reloadedProject.id, reloadedRun.id);
  assert.equal(merged.merge.merged, true);
  assert.equal(mergeCalls.length, 1);
});

test('rollbackCheckpoint clears milestone, worker, Windows receipt, runtime proof, and future follow-up waves including rollback before first wave', async t => {
  const fixture = await createUnityFixture(t);
  const buildCalls = [];
  const executionIdRef = { current: 'exec-rb' };
  const { run, project, store, state, bf } = makeDeferredContext(fixture, { executionIdRef, buildCalls });

  // Chain: A (baseCommit) -> B (fixture.head) -> C (cpC) -> D (cpD)
  const cpA = store.recordCheckpoint(run.id, { nodeId: 'coding', label: 'cpA', gitCommitSha: fixture.baseCommit, gitTag: 'tf-cp-a' });
  await writeFile(path.join(fixture.wt.worktreePath, 'Assets', 'Scripts', 'Main.cs'), 'public class Main { public int Ready = 2; }\n');
  const cpC = await createCheckpoint({ worktreePath: fixture.wt.worktreePath, runId: run.id, nodeId: 'coding', message: 'feat: wave 1' });
  const cpCRec = store.recordCheckpoint(run.id, { nodeId: 'coding', label: 'cpC', gitCommitSha: cpC.commitSha, gitTag: cpC.gitTag });
  await writeFile(path.join(fixture.wt.worktreePath, 'Assets', 'Scripts', 'Main.cs'), 'public class Main { public int Ready = 3; }\n');
  const cpD = await createCheckpoint({ worktreePath: fixture.wt.worktreePath, runId: run.id, nodeId: 'coding', message: 'feat: wave 2' });
  bf.headCommitSha = cpD.commitSha;

  run.blockedMilestone = 'M2';
  state.blockedMilestone = 'M2';
  state.teamAssignment = { tasks: [{ id: 'T1' }] };
  state.brownfieldLayerProgress = { headCommitSha: cpD.commitSha, statuses: {} };
  state.pendingRecovery = { target: 'coding', head: cpD.commitSha };
  state.windowsPlayer = { commit: cpD.commitSha, executionId: 'exec-rb' };
  state.windowsFault = { code: 'archive_failed', faultOwner: 'platform', message: 'err' };
  bf.blockedMilestone = 'M2';
  bf.milestoneGateStatus = 'blocked';
  bf.milestoneSummaries = [{ milestoneId: 'M2', ok: false }];
  bf.windowsReceipt = { commitSha: cpD.commitSha, executionId: 'exec-rb', buildOk: true, bootOk: true };
  bf.runtimeProof = { status: 'failed', ok: false };
  bf.runtimeProofStatus = 'blocked';
  state.followUpWaves = [
    { id: 'w1', status: 'completed', baseCommit: fixture.head, resultCommit: cpC.commitSha, tasks: [{ writePaths: ['Assets/Scripts/Main.cs'] }] },
    { id: 'w2', status: 'completed', baseCommit: cpC.commitSha, resultCommit: cpD.commitSha, tasks: [{ writePaths: ['Assets/Scripts/Main.cs'] }] },
    { id: 'w3', status: 'queued', baseCommit: cpD.commitSha, tasks: [{ writePaths: ['Assets/Scripts/Main.cs'] }] },
  ];

  const engine = createWorkflowEngine({ store, worktreesRoot: fixture.wtRoot, resolveLlm: makeReviewLlm() });
  // 1) Rollback to C keeps completed ancestor wave w1 and drops future w2 + queued w3
  const rbC = await engine.rollbackCheckpoint(project.id, run.id, { checkpointId: cpCRec.id });
  assert.equal(rbC.restoredCommitSha, cpC.commitSha);
  assert.equal(rbC.run.blockedMilestone, undefined);
  for (const key of ['teamAssignment', 'brownfieldLayerProgress', 'pendingRecovery', 'blockedMilestone', 'windowsPlayer', 'windowsFault']) {
    assert.equal(rbC.run.brownfieldState[key], undefined, `state.${key} must be cleared`);
  }
  for (const key of ['blockedMilestone', 'milestoneGateStatus', 'milestoneSummaries', 'windowsReceipt', 'runtimeProof', 'runtimeProofStatus']) {
    assert.equal(rbC.run.brownfieldState.brownfield[key], undefined, `brownfield.${key} must be cleared`);
  }
  assert.deepEqual(rbC.run.brownfieldState.followUpWaves.map(w => w.id), ['w1']);

  // 2) Rollback to A (BEFORE first wave B -> C) MUST clear ALL follow-up waves
  const rbA = await engine.rollbackCheckpoint(project.id, run.id, { checkpointId: cpA.id });
  assert.equal(rbA.restoredCommitSha, fixture.baseCommit);
  assert.deepEqual(rbA.run.brownfieldState.followUpWaves, []);
});

async function runReleaseReworkLoop(t, { dispatchPolicy, errorCode }) {
  const fixture = await createUnityFixture(t);
  const buildCalls = [];
  const mockBuild = makeMockBuild(buildCalls);
  let verifyCount = 0;
  let codingRound = 0;
  let failedOnce = false;
  const { run, project, store, state } = makeDeferredContext(fixture, {
    executionIdRef: { current: 'unused' },
    buildCalls,
  });
  if (dispatchPolicy) run.dispatchPolicy = dispatchPolicy;
  run.enableAutoRework = true;
  run.maxAutoReworkRounds = 3;
  run.workflowGraph.maxReworkRounds = 4;
  state.taskPlan = { source: 'fallback', tasks: [{ id: 'TASK-001', title: 'Fix Main', owner: 'Dev', writePaths: ['Assets/Scripts/Main.cs'] }] };
  run.nodeTraces.api_test.status = 'pending';
  run.nodeTraces.review.status = 'pending';
  run.nodeTraces.release.status = 'pending';

  const engine = {
    store,
    worktreesRoot: fixture.wtRoot,
    activeControllers: new Map(),
    pauseRequested: new Set(),
    emitSse() {},
    async persistRun(pid, rid, mutate) {
      const pair = store.getRun(pid, rid);
      mutate(pair.run);
    },
    resolveLlm: role => ({
      async chat({ purpose }) {
        if (role === 'coding') {
          codingRound += 1;
          return {
            content: JSON.stringify({
              summary: `fix round ${codingRound}`,
              changes: [{ path: 'Assets/Scripts/Main.cs', content: `public class Main { public int Ready = ${codingRound + 1}; }\n` }],
            }),
            receipt: { role: 'coding', purpose, model: 'mock-code', finishReason: 'stop', inputTokens: 10, outputTokens: 10, usageKnown: true, durationMs: 1 },
          };
        }
        if (purpose === 'director_next') {
          return {
            content: JSON.stringify({ action: 'repair', workers: 1, reason: 'Windows build failed on candidate defect, fix in coding', instruction: 'Fix Main.cs' }),
            receipt: { role: 'planning', purpose, model: 'mock-dir', finishReason: 'stop', inputTokens: 10, outputTokens: 10, usageKnown: true, durationMs: 1 },
          };
        }
        return {
          content: JSON.stringify({ verdict: 'pass', summary: 'Clean', checklist: [{ item: 'tests', status: 'pass', note: 'ok' }], issues: [] }),
          receipt: { role: 'review', purpose, model: 'mock-rev', finishReason: 'stop', inputTokens: 10, outputTokens: 10, usageKnown: true, durationMs: 1 },
        };
      },
    }),
    runRepoVerify: async worktreePath => {
      verifyCount += 1;
      const execId = `exec-loop-${verifyCount}`;
      const commitSha = git(worktreePath, 'rev-parse', 'HEAD');
      await writeCandidateProof(worktreePath, commitSha, execId);
      return {
        ok: true,
        exitCode: 0,
        actualExecuted: true,
        command: 'npm test',
        durationMs: 10,
        stdout: `Unity.exe -batchmode -nographics TASKFLOW_EXECUTION_ID=${execId} PlayMode PASS`,
        stderr: '',
        executionId: execId,
      };
    },
    buildWindowsPlayer: async opts => {
      if (!failedOnce) {
        failedOnce = true;
        throw windowsFault(new Error(`Simulated candidate ${errorCode} in Main.cs`), errorCode);
      }
      return mockBuild(opts);
    },
  };

  const finalRun = await executeBrownfieldStateMachine(engine, { projectId: project.id, runId: run.id, startFromNodeId: 'api_test' });
  assert.equal(finalRun.status, 'completed', `expected completed, got ${finalRun.status}: ${finalRun.automaticDelivery?.error || JSON.stringify(finalRun.releaseFailure)}`);
  assert.equal(codingRound, 1);
  assert.equal(buildCalls.length, 1);
  assert.equal(finalRun.brownfieldState.brownfield.headCommitSha, buildCalls[0].commit);
  assert.notEqual(buildCalls[0].commit, fixture.head);
  assert.ok(finalRun.brownfieldState.reworkHistory.some(row => row.failedNodeId === 'release' && row.targetNodeId === 'coding'));
}

test('both supervisor-v1 and legacy schedulers loop release -> coding -> api_test -> review -> release on candidate build/runtime faults', async t => {
  await runReleaseReworkLoop(t, { dispatchPolicy: 'supervisor-v1', errorCode: 'unity_compile_failed' });
  await runReleaseReworkLoop(t, { dispatchPolicy: null, errorCode: 'player_runtime_exception' });
});

test('api_test propagates non-candidate runtime-proof host read errors without routing back to coding', async t => {
  const fixture = await createUnityFixture(t);
  const buildCalls = [];
  const { ctx } = makeDeferredContext(fixture, { executionIdRef: { current: 'exec-io' }, buildCalls });
  ctx.runRepoVerify = async worktreePath => {
    // Create a directory at the report file path to trigger a real EISDIR filesystem read error
    await mkdir(path.join(worktreePath, 'visual-qa', 'runtime-proof.json'), { recursive: true });
    return { ok: true, exitCode: 0, actualExecuted: true, command: 'npm test', durationMs: 5, stdout: 'PASS', stderr: '', executionId: 'exec-io' };
  };
  let caught = null;
  try {
    await executeBrownfieldNode('api_test', {}, ctx);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'api_test must throw when runtime-proof cannot be read');
  assert.equal(caught.faultOwner, 'host');
  assert.equal(caught.code, 'runtime_proof_evidence_error');
  const plan = await resolveAutoReworkPlan(ctx, 'api_test', [['coding', 'api_test', 'review', 'release']], caught, { postCoding: 0 }, { preCoding: 1, postCoding: 3 });
  assert.equal(plan, null);
});
