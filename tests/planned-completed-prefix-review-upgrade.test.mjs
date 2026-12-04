import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openTaskStore } from '../lib/task-store.mjs';
import { projectReviewPolicy } from '../lib/project-review-model.mjs';

const retiredReview = '3e680e0199cb3463c94fdf5dc35d0075e61bb1b17d332617a830ae90f35d0e10';
const trustedUpgrade = {
  workerPolicy: '87f749694d9255c50a62cb4da0cff7ce194e79dff7fa336eadd7e6f0613904e7',
  executorPolicy: '837ae9e87f81a2e30016e359a524e76ba070b4133146d7101656f60d46afdf75',
};
const taskIds = ['A', 'B', 'INTEGRATION'];
const hashes = taskIds.map((_, index) => String(index + 1).repeat(64));
const commits = taskIds.map((_, index) => String(index + 1).repeat(40));

async function prepare(t, currentReview = projectReviewPolicy.hash) {
  const root = path.resolve(os.tmpdir());
  const directory = await mkdtemp(path.join(root, 'task-review-upgrade-'));
  const store = openTaskStore({ filename: path.join(directory, 'tasks.sqlite'), now: () => 1000 });
  t.after(async () => {
    store.close();
    assert.equal(path.dirname(directory), root);
    assert.ok(path.basename(directory).startsWith('task-review-upgrade-'));
    await rm(directory, { recursive: true, force: true });
  });
  store.control.createRun({ runId: 'new-execution', projectId: 'project', projectRevision: 'a'.repeat(64),
    specRevision: 'b'.repeat(64), planRevision: 'c'.repeat(64), deadlineAt: 61_000, budget: { calls: 10, tokens: 1000 },
    tasks: taskIds.map((id, index) => ({ id, dependsOn: taskIds.slice(Math.max(0, index - 1), index), description: id,
      inputs: ['approved'], outputs: ['candidate'], writablePaths: [`src/${id}.mjs`], acceptance: ['tested'], baseCommit: commits[0],
      manifests: { test: { hash: hashes[index], checkIds: ['http'] }, browser: { hash: hashes[index], checkIds: ['browser'] },
        review: { hash: currentReview } }, reservation: { calls: 2, tokens: 100 } })) });
  const descriptor = { executionId: 'original-execution', outcomeHash: 'd'.repeat(64),
    tasks: taskIds.slice(0, 2).map((taskId, index) => ({ taskId, attemptId: `original-${taskId}`, baseCommit: commits[index],
      candidateCommit: commits[index + 1], sourceHash: 'e'.repeat(64), recordHash: 'f'.repeat(64), manifestHash: hashes[index],
      reviewPolicyHash: retiredReview })) };
  return { store, descriptor, runId: 'new-execution', expectedVersion: 1 };
}

test('verified retired dependencies preserve their attempt identity and new work uses the current review policy', async t => {
  const { store, ...request } = await prepare(t);
  const originalBudget = store.query.getRun(request.runId).budget;
  assert.deepEqual(store.control.reuseCompletedPrefix({ ...request, reviewUpgrade: trustedUpgrade }), ['A', 'B']);
  assert.deepEqual(store.query.listAttempts(request.runId), []);
  assert.deepEqual(store.query.getRun(request.runId).budget, originalBudget);
  const reused = store.query.events({ runId: request.runId }).events.filter(event => event.type === 'historical_dependency_reused');
  assert.deepEqual(reused.map(event => [event.taskId, event.attemptId, event.payload.sourceExecutionId, event.payload.sourceAttemptId]),
    request.descriptor.tasks.map(item => [item.taskId, null, request.descriptor.executionId, item.attemptId]));
  for (const taskId of taskIds) assert.equal(store.query.getTask(request.runId, taskId).manifests.review.hash, projectReviewPolicy.hash);
  store.control.bindTaskBase({ runId: request.runId, taskId: 'INTEGRATION', expectedVersion: 1, baseCommit: commits[2], evidenceId: 'trusted-prefix' });
  const { lease } = store.worker.claim({ runId: request.runId, workerId: 'worker' });
  assert.equal(lease.taskId, 'INTEGRATION');
  assert.equal(lease.baseCommit, commits[2]);
  assert.equal(lease.reviewPolicyHash, projectReviewPolicy.hash);
});

test('a retired dependency never carries over without the exact review, worker, executor and destination policy', async t => {
  const { store, ...request } = await prepare(t);
  for (const reviewUpgrade of [undefined, { ...trustedUpgrade, workerPolicy: '0'.repeat(64) },
    { ...trustedUpgrade, executorPolicy: '0'.repeat(64) }]) {
    assert.throws(() => store.control.reuseCompletedPrefix({ ...request, reviewUpgrade }), { code: 'invalid_receipt' });
  }
  const partialMismatch = structuredClone(request);
  partialMismatch.descriptor.tasks[1].reviewPolicyHash = '0'.repeat(64);
  assert.throws(() => store.control.reuseCompletedPrefix({ ...partialMismatch, reviewUpgrade: trustedUpgrade }), { code: 'invalid_receipt' });
  assert.deepEqual(taskIds.map(taskId => store.query.getTask(request.runId, taskId).status), ['pending', 'pending', 'pending']);
  assert.equal(store.query.events({ runId: request.runId }).events.some(event => event.type === 'historical_dependency_reused'), false);
  const { store: wrongDestination, ...wrongRequest } = await prepare(t, '0'.repeat(64));
  assert.throws(() => wrongDestination.control.reuseCompletedPrefix({ ...wrongRequest, reviewUpgrade: trustedUpgrade }), { code: 'invalid_receipt' });
});
