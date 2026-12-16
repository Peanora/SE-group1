import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { createCheckpoint, provisionWorktree, removeWorktree } from '../lib/runtime/git-worktree.mjs';
import { runRepoVerifyCommand } from '../lib/agentic/brownfield.mjs';
import { createWorkflowEngine } from '../lib/agentic/workflow-engine.mjs';
import { evaluateReleasePrerequisites } from '../lib/agentic/workflow/node-registry.mjs';
import {
  captureVerificationEnvironment,
  inspectWorktreeVerificationState,
  parseVerifyCommand,
} from '../lib/agentic/workflow/brownfield-verification.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function createTempBrownfieldRepo(prefix = 'se-c-repo-') {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), prefix));
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'SE Test']);
  git(repoDir, ['config', 'user.email', 'se-test@local.invalid']);
  await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({
    name: 'se-c-sample',
    version: '1.0.0',
    type: 'module',
    scripts: { test: 'node --test math.test.mjs' },
  }, null, 2));
  await writeFile(path.join(repoDir, 'math.mjs'), 'export function add(a, b) { return a + b; }\n');
  await writeFile(
    path.join(repoDir, 'math.test.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './math.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n`,
  );
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'chore: initial passing commit']);
  return { repoDir, head: git(repoDir, ['rev-parse', 'HEAD']) };
}

function createMemoryStore(project, { onSave = null } = {}) {
  const checkpoints = new Map();
  const auditEvents = [];
  let cpSeq = 0;

  return {
    checkpoints,
    auditEvents,
    get(projectId) {
      if (projectId !== project.id) throw new Error(`Project not found: ${projectId}`);
      return project;
    },
    getRun(projectId, runId) {
      if (projectId !== project.id) throw new Error(`Project not found: ${projectId}`);
      const run = project.runs.find(item => item.id === runId);
      if (!run) throw new Error(`Run not found: ${runId}`);
      return { project, run };
    },
    async save(nextProject) {
      if (typeof onSave === 'function') await onSave(nextProject);
    },
    recordCheckpoint(runId, cp) {
      const list = checkpoints.get(runId) || [];
      const existingIdx = cp.id ? list.findIndex(item => item.id === cp.id) : -1;
      if (existingIdx >= 0) {
        list[existingIdx] = { ...list[existingIdx], ...cp };
        checkpoints.set(runId, list);
        return list[existingIdx];
      }
      cpSeq += 1;
      const saved = { id: cp.id || `cp-${cpSeq}`, ...cp };
      list.push(saved);
      checkpoints.set(runId, list);
      return saved;
    },
    getCheckpoint(runId, checkpointId) {
      const found = (checkpoints.get(runId) || []).find(item => item.id === checkpointId);
      if (!found) throw new Error(`Checkpoint not found: ${checkpointId}`);
      return found;
    },
    recordNodeAttempt() {},
    appendAuditEvent(evt) {
      auditEvents.push(evt);
    },
  };
}

function createPassReviewLlm() {
  return () => ({
    async chat({ purpose }) {
      return {
        content: JSON.stringify({
          verdict: 'pass',
          summary: 'Reviewed current diff cleanly',
          checklist: [{ item: 'tests', status: 'pass', note: 'verified' }],
          issues: [],
        }),
        receipt: { role: 'review', purpose, model: 'mock-review', finishReason: 'stop', inputTokens: 10, outputTokens: 10, usageKnown: true, durationMs: 1, error: null },
      };
    },
  });
}

function createMinimalBrownfieldGraph(projectId, repoDir, head) {
  return {
    contractVersion: '1.0.0',
    projectId,
    baseVersionTag: null,
    executionMode: 'brownfield',
    enableCrossCritique: false,
    targetRepoPath: repoDir,
    sourceCommit: head,
    maxReworkRounds: 3,
    nodes: [
      { id: 'intake', kind: 'stage', title: '需求录入', enabled: true, assignedRole: 'product', requireHumanApproval: false, dependsOn: [], writePaths: [], maxRetries: 1 },
      { id: 'coding', kind: 'stage', title: '增量编码', enabled: true, assignedRole: 'coding', requireHumanApproval: false, dependsOn: ['intake'], writePaths: [], maxRetries: 2 },
      { id: 'release', kind: 'stage', title: '候选发布', enabled: true, assignedRole: 'review', requireHumanApproval: false, dependsOn: ['coding'], writePaths: [], maxRetries: 1 },
    ],
  };
}

function makeNodeTraces(overrides = {}) {
  const traces = createPipelineTracer().snapshot();
  for (const [id, patch] of Object.entries(overrides)) {
    traces[id] = { ...(traces[id] || { id, status: 'pending', logs: [], artifacts: [], promptsSent: [] }), ...patch };
  }
  return traces;
}

function buildValidBoundTestResult(snapshot, overrides = {}) {
  return {
    ok: true,
    exitCode: 0,
    command: snapshot.expectedCommand || 'npm test',
    durationMs: 12,
    stdout: 'pass 1',
    stderr: '',
    executedAt: new Date().toISOString(),
    commitSha: snapshot.headCommitSha,
    treeSha: snapshot.treeSha,
    worktreeDirty: false,
    dirtyFiles: [],
    worktreeFingerprint: snapshot.fingerprint,
    worktreePath: snapshot.worktreePath,
    environment: captureVerificationEnvironment(snapshot.worktreePath),
    errorCode: null,
    timedOut: false,
    actualExecuted: true,
    rollbackId: null,
    runSource: 'api_test',
    ...overrides,
  };
}

test('rollback clears testResult and retryNode(api_test) re-executes actual version repo tests (broken fails, good passes with real command)', async t => {
  const { repoDir, head } = await createTempBrownfieldRepo('se-c-rb-repo-');
  const wtRoot = await mkdtemp(path.join(os.tmpdir(), 'se-c-rb-wt-'));
  const wt = await provisionWorktree({ repoPath: repoDir, worktreesRoot: wtRoot, runId: 'rb-run-1', baseCommit: head });
  t.after(async () => {
    await removeWorktree({ repoPath: repoDir, worktreePath: wt.worktreePath, keepBranch: false, branchName: wt.branchName });
    await rm(wtRoot, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  });

  // Checkpoint 1: broken implementation (real npm test exits 1)
  await writeFile(path.join(wt.worktreePath, 'math.mjs'), 'export function add(a, b) { return a - b; }\n');
  const cpBroken = await createCheckpoint({ worktreePath: wt.worktreePath, runId: 'rb-run-1', nodeId: 'coding', message: 'broken math' });

  // Checkpoint 2: fixed implementation using custom `npm run verify` script
  await writeFile(path.join(wt.worktreePath, 'package.json'), JSON.stringify({
    name: 'se-c-sample',
    version: '1.0.0',
    type: 'module',
    scripts: { verify: 'node --test math.test.mjs' },
  }, null, 2));
  await writeFile(path.join(wt.worktreePath, 'math.mjs'), 'export function add(a, b) { return a + b; }\n');
  const cpGoodVerify = await createCheckpoint({ worktreePath: wt.worktreePath, runId: 'rb-run-1', nodeId: 'coding', message: 'good verify script' });

  const initialTest = await runRepoVerifyCommand(wt.worktreePath, 'npm run verify', { baseCommitSha: head, runSource: 'api_test' });
  assert.equal(initialTest.ok, true);
  assert.equal(initialTest.commitSha, cpGoodVerify.commitSha);
  assert.equal(initialTest.command, 'npm run verify');

  const graph = createDefaultWorkflowGraphDraft({ projectId: 'p-rb', executionMode: 'brownfield', targetRepoPath: repoDir, sourceCommit: head });
  for (const id of ['meeting', 'spec', 'planning', 'design_review', 'e2e_test']) {
    graph.nodes.find(n => n.id === id).enabled = false;
  }
  graph.nodes.find(n => n.id === 'coding').dependsOn = ['intake'];
  graph.nodes.find(n => n.id === 'api_test').dependsOn = ['coding'];
  graph.nodes.find(n => n.id === 'review').dependsOn = ['api_test'];
  graph.nodes.find(n => n.id === 'release').dependsOn = ['review'];

  const run = {
    id: 'rb-run-1',
    projectId: 'p-rb',
    executionMode: 'brownfield',
    workflowGraph: graph,
    targetRepoPath: repoDir,
    worktreePath: wt.worktreePath,
    gitBranch: wt.branchName,
    baseCommitSha: head,
    status: 'completed',
    currentNodeId: 'release',
    controlMetrics: { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 },
    nodeTraces: makeNodeTraces({
      intake: { status: 'passed' },
      coding: { status: 'passed' },
      api_test: { status: 'passed', finishedAt: new Date().toISOString(), testCommitSha: cpGoodVerify.commitSha },
      review: { status: 'passed', finishedAt: new Date().toISOString() },
      release: { status: 'passed', finishedAt: new Date().toISOString(), releasedCommitSha: cpGoodVerify.commitSha },
    }),
    artifacts: [],
    brownfieldState: {
      brownfield: {
        ok: true,
        worktreePath: wt.worktreePath,
        branchName: wt.branchName,
        baseCommitSha: head,
        headCommitSha: cpGoodVerify.commitSha,
        verifyCommand: 'npm run verify',
        diff: { changedFiles: ['math.mjs', 'package.json'], patch: '+fixed' },
        testResult: initialTest,
      },
      review: { complete: true, verdict: 'pass', routing: 'accepted', openBlockingIssues: 0, candidateCommit: cpGoodVerify.commitSha },
    },
    automaticDelivery: { status: 'completed' },
  };
  const project = { id: 'p-rb', name: 'RB Test', source: { content: 'Fix add' }, updatedAt: new Date().toISOString(), runs: [run] };
  const store = createMemoryStore(project);
  const cp1Rec = store.recordCheckpoint(run.id, { nodeId: 'coding', label: 'broken', gitCommitSha: cpBroken.commitSha, gitTag: cpBroken.gitTag });
  const cp2Rec = store.recordCheckpoint(run.id, { nodeId: 'coding', label: 'good-verify', gitCommitSha: cpGoodVerify.commitSha, gitTag: cpGoodVerify.gitTag });

  const mergeCalls = [];
  const engine = createWorkflowEngine({
    store,
    worktreesRoot: wtRoot,
    resolveLlm: createPassReviewLlm(),
    mergeWorktreeBranch: async opts => {
      mergeCalls.push(opts);
      return { merged: true, mergeCommitSha: 'f'.repeat(40), targetBranch: 'main', branchName: opts.branchName };
    },
  });

  // 1. Rollback to broken checkpoint -> testResult MUST be cleared, release & merge MUST be blocked
  const rb1 = await engine.rollbackCheckpoint('p-rb', 'rb-run-1', { checkpointId: cp1Rec.id });
  assert.equal(rb1.restoredCommitSha, cpBroken.commitSha);
  assert.equal(rb1.run.brownfieldState.brownfield.testResult, null);
  assert.equal(rb1.run.brownfieldState.brownfield.ok, false);
  assert.equal(rb1.run.brownfieldState.review, undefined);
  assert.equal(rb1.run.nodeTraces.api_test.status, 'pending');
  assert.equal(rb1.run.nodeTraces.release.status, 'pending');
  assert.notEqual(rb1.run.status, 'completed');

  await assert.rejects(() => engine.retryNode('p-rb', 'rb-run-1', { nodeId: 'release', awaitCompletion: true }), err => err.status === 409);
  await assert.rejects(() => engine.mergeBranch('p-rb', 'rb-run-1'), err => err.status === 409);

  // 2. Retry api_test on broken checkpoint -> MUST actually run `npm test` (v1 script) and FAIL with exit 1!
  const failedRetry = await engine.retryNode('p-rb', 'rb-run-1', { nodeId: 'api_test', awaitCompletion: true });
  assert.equal(
    failedRetry.status,
    'failed',
    `Unexpected status: ${JSON.stringify(failedRetry.brownfieldState?.brownfield?.testResult)}`,
  );
  assert.equal(failedRetry.nodeTraces.api_test.status, 'failed');
  assert.equal(failedRetry.brownfieldState.brownfield.testResult.ok, false);
  assert.equal(failedRetry.brownfieldState.brownfield.testResult.exitCode, 1);
  assert.equal(failedRetry.brownfieldState.brownfield.testResult.command, 'npm test');
  assert.equal(failedRetry.brownfieldState.brownfield.testResult.commitSha, cpBroken.commitSha);
  const testLog = failedRetry.artifacts.find(a => a.name === 'brownfield-test.log');
  assert.match(testLog.content, /exitCode=1/u);
  assert.match(testLog.content, new RegExp(cpBroken.commitSha, 'u'));

  // Release & merge still blocked after failed test!
  await assert.rejects(() => engine.retryNode('p-rb', 'rb-run-1', { nodeId: 'release', awaitCompletion: true }), err => err.status === 409);
  await assert.rejects(() => engine.mergeBranch('p-rb', 'rb-run-1'), err => err.status === 409);

  // 3. Rollback to passing checkpoint (which uses `npm run verify`) -> retry api_test MUST execute real `npm run verify` and pass!
  const rb2 = await engine.rollbackCheckpoint('p-rb', 'rb-run-1', { checkpointId: cp2Rec.id });
  assert.equal(rb2.restoredCommitSha, cpGoodVerify.commitSha);
  const passedRetry = await engine.retryNode('p-rb', 'rb-run-1', { nodeId: 'api_test', awaitCompletion: true });
  assert.equal(passedRetry.status, 'completed');
  assert.equal(passedRetry.nodeTraces.api_test.status, 'passed');
  assert.equal(passedRetry.nodeTraces.review.status, 'passed');
  assert.equal(passedRetry.nodeTraces.release.status, 'passed');
  assert.equal(passedRetry.brownfieldState.brownfield.testResult.ok, true);
  assert.equal(passedRetry.brownfieldState.brownfield.testResult.command, 'npm run verify');
  assert.equal(passedRetry.brownfieldState.brownfield.testResult.commitSha, cpGoodVerify.commitSha);
  assert.equal(passedRetry.brownfieldState.brownfield.testResult.rollbackId, rb2.run.lastRollback.id);

  // 4. Uncommitted dirty file change AFTER test passed MUST block mergeBranch & release retry!
  await writeFile(path.join(wt.worktreePath, 'math.mjs'), 'export function add(a, b) { return 999; }\n');
  await assert.rejects(() => engine.mergeBranch('p-rb', 'rb-run-1'), err => err.status === 409 && /未提交变更/u.test(err.message));
  await assert.rejects(() => engine.retryNode('p-rb', 'rb-run-1', { nodeId: 'release', awaitCompletion: true }), err => err.status === 409 && /未提交变更/u.test(err.message));

  // Restore clean file -> mergeBranch succeeds via DI mock without touching host repo
  git(wt.worktreePath, ['checkout', '--', 'math.mjs']);
  const merged = await engine.mergeBranch('p-rb', 'rb-run-1');
  assert.equal(merged.merge.merged, true);
  assert.equal(mergeCalls.length, 1);
  assert.equal(mergeCalls[0].expectedBranchCommit, cpGoodVerify.commitSha);
  assert.equal(git(repoDir, ['rev-parse', 'HEAD']), head);
});

test('retryNode(api_test) without rollback still executes real verify command instead of replaying stale cached result', async t => {
  const { repoDir, head } = await createTempBrownfieldRepo('se-c-retry-repo-');
  const wtRoot = await mkdtemp(path.join(os.tmpdir(), 'se-c-retry-wt-'));
  const wt = await provisionWorktree({ repoPath: repoDir, worktreesRoot: wtRoot, runId: 'retry-run', baseCommit: head });
  t.after(async () => {
    await removeWorktree({ repoPath: repoDir, worktreePath: wt.worktreePath, keepBranch: false, branchName: wt.branchName });
    await rm(wtRoot, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  });

  const snap = await inspectWorktreeVerificationState({ worktreePath: wt.worktreePath, baseCommitSha: head });
  const graph = createDefaultWorkflowGraphDraft({ projectId: 'p-retry', executionMode: 'brownfield', targetRepoPath: repoDir, sourceCommit: head });
  for (const id of ['meeting', 'spec', 'planning', 'design_review', 'e2e_test', 'review']) {
    graph.nodes.find(n => n.id === id).enabled = false;
  }
  graph.nodes.find(n => n.id === 'coding').dependsOn = ['intake'];
  graph.nodes.find(n => n.id === 'api_test').dependsOn = ['coding'];
  graph.nodes.find(n => n.id === 'release').dependsOn = ['api_test'];

  const run = {
    id: 'retry-run',
    projectId: 'p-retry',
    executionMode: 'brownfield',
    workflowGraph: graph,
    targetRepoPath: repoDir,
    worktreePath: wt.worktreePath,
    gitBranch: wt.branchName,
    baseCommitSha: head,
    status: 'failed',
    controlMetrics: { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 },
    nodeTraces: makeNodeTraces({ intake: { status: 'passed' }, coding: { status: 'passed' }, api_test: { status: 'failed' }, release: { status: 'pending' } }),
    artifacts: [],
    brownfieldState: {
      brownfield: {
        ok: false,
        worktreePath: wt.worktreePath,
        branchName: wt.branchName,
        baseCommitSha: head,
        headCommitSha: snap.headCommitSha,
        diff: { changedFiles: [], patch: '' },
        testResult: { ok: false, exitCode: 1, command: 'npm test', stdout: 'OLD_STALE_LOG', stderr: 'old fail' },
      },
    },
  };
  const project = { id: 'p-retry', name: 'Retry Test', source: { content: 'Verify' }, updatedAt: new Date().toISOString(), runs: [run] };
  const store = createMemoryStore(project);

  let verifyCalls = 0;
  const engine = createWorkflowEngine({
    store,
    worktreesRoot: wtRoot,
    resolveLlm: createPassReviewLlm(),
    runRepoVerify: async (worktreePath, command, opts) => {
      verifyCalls += 1;
      return runRepoVerifyCommand(worktreePath, command, opts);
    },
  });

  const retried = await engine.retryNode('p-retry', 'retry-run', { nodeId: 'api_test', awaitCompletion: true });
  assert.equal(verifyCalls, 1);
  assert.equal(retried.status, 'completed');
  assert.equal(retried.nodeTraces.api_test.status, 'passed');
  assert.equal(retried.nodeTraces.release.status, 'passed');
  assert.ok(!retried.artifacts.find(a => a.name === 'brownfield-test.log').content.includes('OLD_STALE_LOG'));
  assert.ok(retried.verificationWarnings.some(w => /review.*已关闭/u.test(w)));
});

test('evidence binding rejects version/tree/command/environment/rollback mismatches and abnormal commands instead of trusting timestamps', async t => {
  const { repoDir, head } = await createTempBrownfieldRepo('se-c-ev-repo-');
  const wtRoot = await mkdtemp(path.join(os.tmpdir(), 'se-c-ev-wt-'));
  const wt = await provisionWorktree({ repoPath: repoDir, worktreesRoot: wtRoot, runId: 'ev-run', baseCommit: head });
  t.after(async () => {
    await removeWorktree({ repoPath: repoDir, worktreePath: wt.worktreePath, keepBranch: false, branchName: wt.branchName });
    await rm(wtRoot, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  });

  // Unsupported / shell-injected verify commands must fail closed instead of falling back to npm test
  assert.equal(parseVerifyCommand('make test').ok, false);
  assert.equal(parseVerifyCommand('npm test && echo pwned').ok, false);
  const badCmdRes = await runRepoVerifyCommand(wt.worktreePath, 'make test');
  assert.equal(badCmdRes.ok, false);
  assert.equal(badCmdRes.errorCode, 'unsupported_verify_command');
  assert.equal(badCmdRes.actualExecuted, false);

  const snap = await inspectWorktreeVerificationState({ worktreePath: wt.worktreePath, baseCommitSha: head });
  const baseRun = testResult => ({
    executionMode: 'brownfield',
    worktreePath: wt.worktreePath,
    workflowGraph: createDefaultWorkflowGraphDraft({ projectId: 'p-ev', executionMode: 'brownfield', targetRepoPath: repoDir, sourceCommit: head }),
    nodeTraces: makeNodeTraces({
      design_review: { status: 'passed' },
      coding: { status: 'passed' },
      api_test: { status: 'passed', finishedAt: new Date(Date.now() + 5000).toISOString(), testCommitSha: snap.headCommitSha },
      review: { status: 'passed', finishedAt: new Date(Date.now() + 5000).toISOString() },
      release: { status: 'passed', releasedCommitSha: snap.headCommitSha },
    }),
    brownfieldState: {
      brownfield: { ok: true, worktreePath: wt.worktreePath, headCommitSha: snap.headCommitSha, verifyCommand: 'npm test', testResult },
      review: { complete: true, verdict: 'pass', openBlockingIssues: 0, candidateCommit: snap.headCommitSha },
    },
  });

  // Positive control: fully bound evidence passes
  const goodResult = buildValidBoundTestResult(snap);
  assert.equal(evaluateReleasePrerequisites(baseRun(goodResult), { liveSnapshot: snap, requireCompletedRelease: true }).ok, true);

  // Negative cases: each flaw must block release & merge even with fresh future api_test.finishedAt
  const negativeCases = [
    ['missing testResult', null, undefined],
    ['command error code', buildValidBoundTestResult(snap, { errorCode: 'ENOENT' }), undefined],
    ['synthetic skipped', buildValidBoundTestResult(snap, { actualExecuted: false }), undefined],
    ['commitSha mismatch', buildValidBoundTestResult(snap, { commitSha: '1'.repeat(40) }), undefined],
    ['treeSha mismatch', buildValidBoundTestResult(snap, { treeSha: '2'.repeat(40) }), undefined],
    ['command mismatch', buildValidBoundTestResult(snap, { command: 'npm run lint' }), undefined],
    ['environment mismatch', buildValidBoundTestResult(snap, { environment: { platform: 'plan9', arch: 'mips', nodeVersion: 'v0.1.0', cwd: wt.worktreePath } }), undefined],
    ['dirty testResult', buildValidBoundTestResult(snap, { worktreeDirty: true }), undefined],
    ['pre-rollback test with newer trace timestamp', buildValidBoundTestResult(snap, { rollbackId: 'rb-old' }), { id: 'rb-new', restoredCommitSha: snap.headCommitSha, at: new Date().toISOString() }],
  ];
  for (const [label, badResult, lastRollback] of negativeCases) {
    const candidate = baseRun(badResult);
    if (lastRollback) candidate.lastRollback = lastRollback;
    const verdict = evaluateReleasePrerequisites(candidate, { liveSnapshot: snap, requireCompletedRelease: true });
    assert.equal(verdict.ok, false, `Expected blocker for case: ${label}`);
  }
});

test('minimal graph intake->coding->release blocks exit=1 and missing results, while passing valid verified runs with unverified warnings', async t => {
  const { repoDir, head } = await createTempBrownfieldRepo('se-c-min-repo-');
  const wtRoot = await mkdtemp(path.join(os.tmpdir(), 'se-c-min-wt-'));
  const wt = await provisionWorktree({ repoPath: repoDir, worktreesRoot: wtRoot, runId: 'min-run', baseCommit: head });
  t.after(async () => {
    await removeWorktree({ repoPath: repoDir, worktreePath: wt.worktreePath, keepBranch: false, branchName: wt.branchName });
    await rm(wtRoot, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  });

  const snap = await inspectWorktreeVerificationState({ worktreePath: wt.worktreePath, baseCommitSha: head });
  const minimalGraph = createMinimalBrownfieldGraph('p-min', repoDir, head);

  // Negative 1: known exit=1 MUST NOT pass in minimal graph (api_test & review absent)
  const failedMinimalRun = {
    executionMode: 'brownfield',
    worktreePath: wt.worktreePath,
    workflowGraph: minimalGraph,
    nodeTraces: { intake: { status: 'passed' }, coding: { status: 'passed' } },
    brownfieldState: {
      brownfield: {
        ok: false,
        worktreePath: wt.worktreePath,
        headCommitSha: snap.headCommitSha,
        testResult: buildValidBoundTestResult(snap, { ok: false, exitCode: 1 }),
      },
    },
  };
  const failVerdict = evaluateReleasePrerequisites(failedMinimalRun, { liveSnapshot: snap });
  assert.equal(failVerdict.ok, false);
  assert.ok(failVerdict.blockers.some(b => /exit.*1|exitCode=1/u.test(b)));

  // Negative 2: missing/unverified testResult MUST NOT pass in minimal graph
  const missingMinimalRun = structuredClone(failedMinimalRun);
  missingMinimalRun.brownfieldState.brownfield.ok = true;
  missingMinimalRun.brownfieldState.brownfield.testResult = null;
  const missingVerdict = evaluateReleasePrerequisites(missingMinimalRun, { liveSnapshot: snap });
  assert.equal(missingVerdict.ok, false);
  assert.ok(missingVerdict.blockers.some(b => /缺失目标仓库测试结果/u.test(b)));

  // Negative 2b: review disabled with api_test enabled and exit=1 MUST NOT pass
  const reviewDisabledFailRun = structuredClone(failedMinimalRun);
  reviewDisabledFailRun.workflowGraph = createDefaultWorkflowGraphDraft({
    projectId: 'p-min',
    executionMode: 'brownfield',
    targetRepoPath: repoDir,
    sourceCommit: head,
  });
  for (const id of ['meeting', 'spec', 'planning', 'design_review', 'e2e_test', 'review']) {
    reviewDisabledFailRun.workflowGraph.nodes.find(n => n.id === id).enabled = false;
  }
  reviewDisabledFailRun.nodeTraces.api_test = { status: 'failed' };
  const reviewDisabledVerdict = evaluateReleasePrerequisites(reviewDisabledFailRun, { liveSnapshot: snap });
  assert.equal(reviewDisabledVerdict.ok, false);

  // Positive: genuinely tested & passed minimal graph passes release with explicit unverified warnings
  const validMinimalRun = {
    id: 'min-run',
    projectId: 'p-min',
    executionMode: 'brownfield',
    workflowGraph: minimalGraph,
    targetRepoPath: repoDir,
    worktreePath: wt.worktreePath,
    gitBranch: wt.branchName,
    baseCommitSha: head,
    status: 'paused',
    controlMetrics: { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 },
    nodeTraces: makeNodeTraces({ intake: { status: 'passed' }, coding: { status: 'passed' }, release: { status: 'pending' } }),
    artifacts: [],
    brownfieldState: {
      brownfield: {
        ok: true,
        worktreePath: wt.worktreePath,
        branchName: wt.branchName,
        baseCommitSha: head,
        headCommitSha: snap.headCommitSha,
        diff: { changedFiles: [], patch: '' },
        testResult: buildValidBoundTestResult(snap, { runSource: 'coding' }),
      },
    },
  };
  const project = { id: 'p-min', name: 'Minimal BF', source: { content: 'Min' }, updatedAt: new Date().toISOString(), runs: [validMinimalRun] };
  const store = createMemoryStore(project);
  const engine = createWorkflowEngine({ store, worktreesRoot: wtRoot, resolveLlm: createPassReviewLlm() });

  const released = await engine.retryNode('p-min', 'min-run', { nodeId: 'release', awaitCompletion: true });
  assert.equal(released.status, 'completed');
  assert.equal(released.nodeTraces.release.status, 'passed');
  assert.ok(released.verificationWarnings.some(w => /api_test.*已关闭/u.test(w)));
  assert.ok(released.verificationWarnings.some(w => /review.*已关闭/u.test(w)));
  const summaryDoc = released.artifacts.find(a => a.name === 'DELIVERY-SUMMARY.md');
  assert.match(summaryDoc.content, /未验证项提示/u);
  const { createDevelopmentAccess } = await import('../desktop/development.mjs');
  const access = createDevelopmentAccess({
    store: { getPersistedRunSnapshot: (pid, id) => structuredClone(store.getRun(pid, id).run) },
  });
  const report = await access.read(project.id, released.id);
  assert.equal(report.commit, snap.headCommitSha);
  assert.equal(report.verified, true);
  assert.ok(report.warnings.some(w => /review.*已关闭/u.test(w)));
  const original = released.releaseReceipt;
  released.releaseReceipt = { ...original, candidateCommit: 'a'.repeat(40) };
  assert.equal((await access.read(project.id, released.id)).verified, false);
  released.releaseReceipt = original;
  released.brownfieldState.brownfield.testResult.exitCode = 1;
  assert.equal((await access.read(project.id, released.id)).verified, false);
});

test('ENOSPC during pause, resume, retry, rollback, humanDecision, and start rolls back memory state and recovers cleanly', async () => {
  let failSave = true;
  const enospcError = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  const sseEvents = [];
  const sseBroker = { publish: evt => sseEvents.push(evt) };

  const graph = createMinimalBrownfieldGraph('p-disk', '/tmp/fake-repo', 'a'.repeat(40));
  const run = {
    id: 'run-disk',
    projectId: 'p-disk',
    executionMode: 'brownfield',
    workflowGraph: graph,
    targetRepoPath: '/tmp/fake-repo',
    worktreePath: '/tmp/fake-wt',
    gitBranch: 'taskflow/run-disk',
    baseCommitSha: 'a'.repeat(40),
    status: 'running',
    currentNodeId: 'coding',
    updatedAt: '2026-01-01T00:00:00.000Z',
    controlMetrics: { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 },
    nodeTraces: makeNodeTraces({ intake: { status: 'passed' }, coding: { status: 'passed' }, release: { status: 'pending' } }),
    artifacts: [],
    brownfieldState: { brownfield: { ok: true, headCommitSha: 'b'.repeat(40), testResult: { ok: true, exitCode: 0 } } },
    automaticDelivery: { status: 'running' },
  };
  const project = {
    id: 'p-disk',
    name: 'Disk Full Test',
    source: { content: 'Keep state consistent' },
    updatedAt: '2026-01-01T00:00:00.000Z',
    runs: [run],
  };
  const store = createMemoryStore(project, {
    async onSave() {
      if (failSave) throw enospcError();
    },
  });
  const cp = store.recordCheckpoint(run.id, { nodeId: 'coding', label: 'cp1', gitCommitSha: 'a'.repeat(40), gitTag: 'taskflow/run-disk/coding-1' });

  const engine = createWorkflowEngine({
    store,
    sseBroker,
    worktreesRoot: '/tmp/fake-wt-root',
    resolveLlm: createPassReviewLlm(),
    rewindToCheckpoint: async ({ targetCommitSha }) => ({ rescueRef: 'refs/taskflow-rescue/run-disk/1', restoredCommitSha: targetCommitSha }),
    diffSinceCommit: async ({ baseCommitSha }) => ({ baseCommitSha, headCommitSha: baseCommitSha, changedFiles: [], statSummary: 'No changes', patch: '' }),
  });

  // 1. pauseRun ENOSPC: status must stay 'running', pauses must stay 0, no SSE emitted
  await assert.rejects(() => engine.pauseRun('p-disk', 'run-disk'), err => err.code === 'ENOSPC');
  assert.equal(run.status, 'running');
  assert.equal(run.automaticDelivery.status, 'running');
  assert.equal(run.controlMetrics.pauses, 0);
  assert.equal(run.pauseRequested, undefined);
  assert.equal(project.updatedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(sseEvents.length, 0);

  // Recover disk space -> pauseRun now succeeds cleanly!
  failSave = false;
  const paused = await engine.pauseRun('p-disk', 'run-disk');
  assert.equal(paused.status, 'paused');
  assert.equal(paused.automaticDelivery.status, 'paused');
  assert.equal(paused.controlMetrics.pauses, 1);
  assert.equal(sseEvents.length, 1);

  // 2. resumeRun ENOSPC: status must stay 'paused'
  failSave = true;
  await assert.rejects(() => engine.resumeRun('p-disk', 'run-disk'), err => err.code === 'ENOSPC');
  assert.equal(run.status, 'paused');
  assert.equal(run.automaticDelivery.status, 'paused');
  assert.equal(sseEvents.length, 1);

  // 3. rollbackCheckpoint ENOSPC: rollbacks counter & testResult & lastRollback must remain unchanged
  await assert.rejects(() => engine.rollbackCheckpoint('p-disk', 'run-disk', { checkpointId: cp.id }), err => err.code === 'ENOSPC');
  assert.equal(run.controlMetrics.rollbacks, 0);
  assert.equal(run.lastRollback, undefined);
  assert.ok(run.brownfieldState.brownfield.testResult);

  // Recover -> rollbackCheckpoint succeeds with rollbacks=1 and clears testResult
  failSave = false;
  const rolled = await engine.rollbackCheckpoint('p-disk', 'run-disk', { checkpointId: cp.id });
  assert.equal(rolled.run.controlMetrics.rollbacks, 1);
  assert.equal(rolled.run.brownfieldState.brownfield.testResult, null);

  // 4. retryNode ENOSPC: retries counter & status remain unchanged
  failSave = true;
  await assert.rejects(() => engine.retryNode('p-disk', 'run-disk', { nodeId: 'coding' }), err => err.code === 'ENOSPC');
  assert.equal(run.controlMetrics.retries, 0);
  assert.equal(run.status, 'paused');
  assert.equal(run.nodeTraces.coding.status, 'passed');

  // 5. humanDecision ENOSPC: awaiting_human and pendingHumanNodeId remain intact, then recover cleanly
  run.status = 'awaiting_human';
  run.pendingHumanNodeId = 'coding';
  await assert.rejects(() => engine.humanDecision('p-disk', 'run-disk', { nodeId: 'coding', action: 'reject' }), err => err.code === 'ENOSPC');
  assert.equal(run.status, 'awaiting_human');
  assert.equal(run.pendingHumanNodeId, 'coding');

  failSave = false;
  const rejected = await engine.humanDecision('p-disk', 'run-disk', { nodeId: 'coding', action: 'reject' });
  assert.equal(rejected.status, 'stopped');
  assert.equal(rejected.pendingHumanNodeId, null);

  // 6. startBrownfieldRun ENOSPC: must not leave phantom run in project.runs
  failSave = true;
  const beforeCount = project.runs.length;
  await assert.rejects(
    () => engine.startBrownfieldRun('p-disk', { targetRepoPath: '/tmp/fake-repo', sourceCommit: 'a'.repeat(40) }),
    err => err.code === 'ENOSPC',
  );
  assert.equal(project.runs.length, beforeCount);

  // 7. Greenfield pauseRun ENOSPC: must not invoke deliveryController.requestPause until persistence succeeds
  let greenfieldPauseCalls = 0;
  const gfRun = {
    id: 'run-gf-disk',
    projectId: 'p-disk',
    executionMode: 'greenfield',
    status: 'running',
    updatedAt: '2026-01-01T00:00:00.000Z',
    controlMetrics: { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 },
    automaticDelivery: { status: 'running' },
  };
  project.runs.push(gfRun);
  const gfEngine = createWorkflowEngine({
    store,
    sseBroker,
    worktreesRoot: '/tmp/fake-wt-root',
    resolveLlm: createPassReviewLlm(),
    agenticDelivery: {
      requestPause() {
        greenfieldPauseCalls += 1;
      },
    },
  });
  failSave = true;
  await assert.rejects(() => gfEngine.pauseRun('p-disk', 'run-gf-disk'), err => err.code === 'ENOSPC');
  assert.equal(greenfieldPauseCalls, 0);
  assert.equal(gfRun.controlMetrics.pauses, 0);
  assert.equal(gfRun.pauseRequested, undefined);
  failSave = false;
  const gfPaused = await gfEngine.pauseRun('p-disk', 'run-gf-disk');
  assert.equal(greenfieldPauseCalls, 1);
  assert.equal(gfPaused.controlMetrics.pauses, 1);
  assert.equal(gfPaused.pauseRequested, true);
});
