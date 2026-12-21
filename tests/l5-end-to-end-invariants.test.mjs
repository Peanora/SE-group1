import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  assertCandidateRevisionReleaseSafe,
  assertEvidenceMatchesRevision,
  getCurrentCandidateRevision,
  reconcilePendingMutation,
} from '../lib/agentic/workflow/candidate-revision.mjs';
import { createMicroIterationService } from '../lib/agentic/workflow/micro-iterate.mjs';
import { openMergeQueueStore, processLeasedMergeItem } from '../lib/agentic/workflow/merge-queue.mjs';
import { injectDesignInspectorHtml, validateInspectorSelectionMessage } from '../desktop/preview-inspector.mjs';

const execFileAsync = promisify(execFile);

async function git(cwd, args) {
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', ...args],
    { cwd, encoding: 'utf8', windowsHide: true },
  );
  return stdout.trim();
}

test('preview-inspector validates nonce/origin/frame strictly and redacts sensitive fields (C07 / R9)', () => {
  const nonce = 'a1b2c3d4e5f60718';
  const html = injectDesignInspectorHtml('<html><body><button id="save">Save</button></body></html>', nonce);
  assert.match(html.toString('utf8'), /data-tf-inspector="1"/u);

  const rawMsg = {
    type: 'tf-design-select',
    nonce,
    element: {
      selector: '#save',
      tagName: 'button',
      id: 'save',
      text: 'Save',
      outerHtml: '<button id="save">Save</button>',
      styles: { color: 'rgb(0, 0, 0)' },
      sanitizedUrl: 'http://127.0.0.1:5000/page?token=secret123',
    },
  };

  // Spoofed origin or wrong frame or wrong nonce must all be rejected.
  assert.equal(validateInspectorSelectionMessage(rawMsg, { expectedNonce: nonce, expectedOrigin: 'http://127.0.0.1:5000', actualOrigin: 'http://evil.invalid', sameFrame: true }), null);
  assert.equal(validateInspectorSelectionMessage(rawMsg, { expectedNonce: nonce, expectedOrigin: 'http://127.0.0.1:5000', actualOrigin: 'http://127.0.0.1:5000', sameFrame: false }), null);
  assert.equal(validateInspectorSelectionMessage({ ...rawMsg, nonce: 'deadbeefdeadbeef' }, { expectedNonce: nonce, expectedOrigin: 'http://127.0.0.1:5000', actualOrigin: 'http://127.0.0.1:5000', sameFrame: true }), null);

  const ok = validateInspectorSelectionMessage(rawMsg, {
    expectedNonce: nonce,
    expectedOrigin: 'http://127.0.0.1:5000',
    actualOrigin: 'http://127.0.0.1:5000',
    sameFrame: true,
  });
  assert.equal(ok.selector, '#save');
  // Query params stripped.
  assert.equal(ok.sanitizedUrl, 'http://127.0.0.1:5000/page');
});

async function setupCandidateRepo(repo) {
  await execFileAsync('git', ['init', '-b', 'main', repo], { windowsHide: true });
  await writeFile(path.join(repo, 'app.js'), 'export const value = 1;\n');
  await writeFile(path.join(repo, 'other.js'), 'export const other = 1;\n');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-m', 'init']);
  const baseCommitSha = await git(repo, ['rev-parse', 'HEAD']);

  await git(repo, ['checkout', '-b', 'taskflow/run-1']);
  await writeFile(path.join(repo, 'app.js'), 'export const value = 2;\n');
  await git(repo, ['add', 'app.js']);
  await git(repo, ['commit', '-m', 'feat: initial candidate']);
  const rev1CommitSha = await git(repo, ['rev-parse', 'HEAD']);
  await git(repo, ['checkout', 'main']);
  return { baseCommitSha, rev1CommitSha };
}

function createVerifiedRunFixture(baseCommitSha, rev1CommitSha) {
  return {
    id: 'run-1',
    projectId: 'proj-1',
    executionMode: 'brownfield',
    status: 'completed',
    baseCommitSha,
    gitBranch: 'taskflow/run-1',
    nodeEvidenceVersion: 2,
    deliverySummary: { passed: true },
    mergedBranchInfo: null,
    nodeTraces: {
      intake: { status: 'passed', evidence: { version: 2 } },
      api_test: { status: 'passed', testCommitSha: rev1CommitSha, evidence: { digest: 'old-api' } },
      review: { status: 'passed', evidence: { digest: 'old-rev' } },
      release: { status: 'passed', releasedCommitSha: rev1CommitSha, evidence: { digest: 'old-rel' } },
    },
    brownfieldState: {
      brownfield: {
        baseCommitSha,
        headCommitSha: rev1CommitSha,
        testResult: { ok: true, commitSha: rev1CommitSha },
        ok: true,
      },
      review: { decision: 'pass' },
      releaseVerification: { ok: true },
    },
  };
}

async function runMicroIterationAndAssertInvalidation(repo, run, rev1, rev1CommitSha) {
  const micro = createMicroIterationService();
  const proposed = micro.proposeScope({
    run,
    projectId: 'proj-1',
    runId: 'run-1',
    actor: 'local-owner',
    annotations: [{ path: 'app.js', side: 'new', line: 1, comment: '改为 3' }],
  });
  assert.deepEqual(proposed.allowedPaths, ['app.js']);
  const persistRun = async (_pid, _rid, mutator) => { mutator(run); };

  let rev2CommitSha = '';
  const microResult = await micro.execute({
    run,
    projectId: 'proj-1',
    runId: 'run-1',
    actor: 'local-owner',
    expectedRevisionId: rev1.revisionId,
    expectedHeadCommit: rev1CommitSha,
    confirmedScopeId: proposed.confirmedScopeId,
    idempotencyKey: 'idem-1',
    instruction: '微调数值为 3',
    confirmed: true,
    persistRun,
    runScopedCoder: async ({ allowedPaths }) => {
      assert.deepEqual(allowedPaths, ['app.js']);
      await git(repo, ['checkout', 'taskflow/run-1']);
      await writeFile(path.join(repo, 'app.js'), 'export const value = 3;\n');
      await git(repo, ['add', 'app.js']);
      await git(repo, ['commit', '-m', 'fix(micro): update value to 3']);
      rev2CommitSha = await git(repo, ['rev-parse', 'HEAD']);
      await git(repo, ['checkout', 'main']);
      return { newHeadCommit: rev2CommitSha, changedPaths: ['app.js'] };
    },
    runTargetedVerify: async () => ({ ok: true, command: 'node --check app.js', durationMs: 12, summary: 'syntax ok' }),
  });

  const replay = await micro.execute({
    run, projectId: 'proj-1', runId: 'run-1', actor: 'local-owner',
    expectedRevisionId: rev1.revisionId, expectedHeadCommit: rev1CommitSha,
    confirmedScopeId: proposed.confirmedScopeId, idempotencyKey: 'idem-1', confirmed: true, persistRun,
    runScopedCoder: async () => { throw new Error('must not re-run'); },
  });
  assert.equal(replay.idempotentReplay, true);

  await assert.rejects(
    micro.execute({
      run, projectId: 'proj-1', runId: 'run-1', actor: 'local-owner',
      expectedRevisionId: rev1.revisionId, expectedHeadCommit: rev1CommitSha,
      confirmedScopeId: proposed.confirmedScopeId, idempotencyKey: 'idem-2', confirmed: true, persistRun,
      runScopedCoder: async () => ({ newHeadCommit: rev2CommitSha }),
    }),
    /已被使用，禁止重放/u,
  );

  assert.equal(run.nodeEvidenceVersion, 2);
  assert.equal(run.nodeTraces.intake.evidence.version, 2);
  assert.equal(run.nodeTraces.api_test.status, 'pending');
  assert.equal(run.nodeTraces.api_test.testCommitSha, undefined);
  assert.equal(run.nodeTraces.review.status, 'pending');
  assert.equal(run.nodeTraces.release.status, 'pending');
  assert.equal(run.brownfieldState.review, undefined);
  assert.equal(run.brownfieldState.releaseVerification, undefined);
  assert.equal(microResult.targetedVerification.releaseEligible, false);

  assert.throws(() => assertEvidenceMatchesRevision(run, { revisionId: rev1.revisionId, commitSha: rev1CommitSha }), /旧候选修订/u);
  assert.throws(() => assertCandidateRevisionReleaseSafe(run), /局部验证（targeted）/u);

  run.candidateRevision.mutationState = 'mutation_pending';
  run.candidateRevision.pendingMutation = { expectedHeadCommit: rev2CommitSha };
  assert.throws(() => assertCandidateRevisionReleaseSafe(run), /mutation_pending/u);
  const rec = reconcilePendingMutation(run, rev2CommitSha);
  assert.equal(rec.reconciled, true);
  assert.equal(rec.committed, false);
  return { microResult, rev2CommitSha };
}

test('End-to-End Cross-Cutting Invariant: verified -> micro-iterate invalidates all receipts -> targeted verify cannot release -> Merge Queue catches target drift & stale fencingToken -> re-integrates & promotes exact verified SHA', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf-e2e-inv-'));
  const repo = path.join(root, 'repo');
  const worktreesRoot = path.join(root, 'worktrees');
  let mq = null;
  t.after(async () => {
    mq?.close();
    await rm(root, { recursive: true, force: true });
  });

  const { baseCommitSha, rev1CommitSha } = await setupCandidateRepo(repo);
  const run = createVerifiedRunFixture(baseCommitSha, rev1CommitSha);
  const rev1 = getCurrentCandidateRevision(run);
  assert.equal(assertCandidateRevisionReleaseSafe(run).ok, true);

  const { microResult, rev2CommitSha } = await runMicroIterationAndAssertInvalidation(repo, run, rev1, rev1CommitSha);

  run.nodeTraces.api_test = { status: 'passed', testCommitSha: rev2CommitSha, evidence: { digest: 'new-api-rev2' } };
  run.nodeTraces.review = { status: 'passed', evidence: { digest: 'new-rev-rev2' } };
  run.nodeTraces.release = { status: 'passed', releasedCommitSha: rev2CommitSha, evidence: { digest: 'new-rel-rev2' } };
  assert.equal(assertCandidateRevisionReleaseSafe(run).ok, true);

  mq = openMergeQueueStore(path.join(root, 'mq.sqlite'));
  const queued = mq.enqueue({
    projectId: 'proj-1',
    runId: 'run-1',
    candidateRevisionId: microResult.revision.revisionId,
    candidateCommitSha: rev2CommitSha,
    branchName: 'taskflow/run-1',
    targetBranch: 'main',
    evidenceDigest: 'new-rel-rev2',
  });

  const lease1 = mq.leaseNext({ projectId: 'proj-1', leaseOwner: 'worker-1' });
  assert.equal(lease1.id, queued.id);
  assert.equal(lease1.fencingToken, 1);

  const staleOutcome = await processLeasedMergeItem({
    queueStore: mq,
    item: lease1,
    repoPath: repo,
    worktreesRoot,
    requeueOnStaleTarget: true,
    verifyIntegrationCommit: async () => ({ ok: true, summary: 'integration tests passed' }),
    beforePromoteHook: async () => {
      await writeFile(path.join(repo, 'other.js'), 'export const other = 99;\n');
      await git(repo, ['add', 'other.js']);
      await git(repo, ['commit', '-m', 'chore: concurrent main advance']);
    },
  });
  assert.equal(staleOutcome.status, 'queued');
  assert.equal(staleOutcome.diagnostics.reason, 'target_branch_moved_during_verification');
  assert.equal((await readFile(path.join(repo, 'app.js'), 'utf8')).trim(), 'export const value = 1;');

  const lease2 = mq.leaseNext({ projectId: 'proj-1', leaseOwner: 'worker-2' });
  assert.equal(lease2.fencingToken, 2);
  assert.throws(
    () => mq.transitionWithFence(lease1.id, lease1.fencingToken, { status: 'merged' }),
    err => err.code === 'stale_fencing_token',
  );

  let verifiedIntegrationSha = '';
  const merged = await processLeasedMergeItem({
    queueStore: mq,
    item: lease2,
    repoPath: repo,
    worktreesRoot,
    verifyIntegrationCommit: async ({ worktreePath, integrationCommitSha }) => {
      verifiedIntegrationSha = integrationCommitSha;
      assert.equal((await readFile(path.join(worktreePath, 'app.js'), 'utf8')).trim(), 'export const value = 3;');
      assert.equal((await readFile(path.join(worktreePath, 'other.js'), 'utf8')).trim(), 'export const other = 99;');
      return { ok: true, summary: 'verified on latest main' };
    },
  });

  assert.equal(merged.status, 'merged');
  assert.equal(merged.integrationCommitSha, verifiedIntegrationSha);
  assert.equal(await git(repo, ['rev-parse', 'HEAD']), verifiedIntegrationSha);
  assert.equal((await readFile(path.join(repo, 'app.js'), 'utf8')).trim(), 'export const value = 3;');
  assert.equal((await readFile(path.join(repo, 'other.js'), 'utf8')).trim(), 'export const other = 99;');
});
