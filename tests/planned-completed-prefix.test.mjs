import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { completedPrefixTask, completedSerialPrefix, failedBeforeAnyDependencyTask, inspectCompletedPrefixDescriptor, isCompatibleCompletedDependencyReview, orderedSerialTasks } from '../lib/planned-completed-prefix.mjs';
import { openTaskStore } from '../lib/task-store.mjs';
import { isCompletedDependencyReviewPolicy } from '../lib/planned-worker-seals.mjs';

test('unchanged dependency reviews accept only the exact retired review, worker and executor triple', () => {
  const review = '3e680e0199cb3463c94fdf5dc35d0075e61bb1b17d332617a830ae90f35d0e10';
  const worker = '87f749694d9255c50a62cb4da0cff7ce194e79dff7fa336eadd7e6f0613904e7';
  const executor = '837ae9e87f81a2e30016e359a524e76ba070b4133146d7101656f60d46afdf75';
  assert.equal(isCompletedDependencyReviewPolicy(review, worker, executor), true);
  const different = '0'.repeat(64);
  assert.equal(isCompletedDependencyReviewPolicy(different, worker, executor), false);
  assert.equal(isCompletedDependencyReviewPolicy(review, different, executor), false);
  assert.equal(isCompletedDependencyReviewPolicy(review, worker, different), false);
  assert.equal(isCompatibleCompletedDependencyReview(review, different, worker, executor), false);
});

test('only a fully settled no-work graph leaves the earlier task prefix available', () => {
  const tasks = ['A', 'FINAL'].map(id => ({ id, status: 'pending', record: null, history: [] }));
  const failedSetup = { status: 'failed', terminationConfirmed: true, totalModelCalls: 0, modelCalls: [], attempts: [], batches: [], tasks };
  assert.equal(failedBeforeAnyDependencyTask(failedSetup), true);
  for (const change of [{ terminationConfirmed: false }, { attempts: [{ attemptId: 'some-attempt' }] }, { modelCalls: [{ role: 'coding' }] },
    { batches: [{ status: 'failed' }] }, { candidateCommit: '1'.repeat(40) }, { tasks: [{ ...tasks[0], status: 'failed' }, tasks[1]] }]) {
    assert.equal(failedBeforeAnyDependencyTask({ ...failedSetup, ...change }), false);
  }
});

const H = value => value.repeat(64);
const C = value => value.repeat(40);
const seed = C('1');
const reviewPolicyHash = H('a');
const definition = (id, dependsOn, manifestHash) => ({ id, dependsOn, description: id, inputs: ['approved'], outputs: ['candidate'],
  writablePaths: [`src/${id}.mjs`], acceptance: ['tested'], baseCommit: seed,
  manifests: { test: { hash: manifestHash, checkIds: ['http'] }, browser: { hash: manifestHash, checkIds: ['browser'] }, review: { hash: reviewPolicyHash } },
  reservation: { calls: 2, tokens: 100 } });
const tasks = [definition('A', [], H('b')), definition('B', ['A'], H('c')), definition('FINAL', ['B'], H('d'))];

function failedGraph() {
  const [first, second] = tasks.map((task, index) => {
    const baseCommit = index === 0 ? seed : C('2'), candidateCommit = C(String(index + 2));
    return { id: task.id, status: 'completed', attemptId: `old-${task.id}`, baseCommit, candidateCommit, record: {
      baseCommit, candidateCommit, manifestHash: task.manifests.test.hash, reviewPolicyHash,
      ...(index ? { initialSource: { sourceHash: H('1') } } : {}),
      versions: [{ sourceHash: H(String(index + 1)) }],
    } };
  });
  const completed = [first, second];
  return { status: 'failed', terminationConfirmed: true, reworks: [], merges: [], integrationTaskId: 'FINAL', seed: { sourceCommit: seed },
    tasks: [...completed, { id: 'FINAL', status: 'failed' }],
    batches: completed.map(task => ({ taskIds: [task.id], status: 'completed', baseCommit: task.baseCommit, candidateCommit: task.candidateCommit })),
    attempts: completed.map(task => ({ ...completedPrefixTask(task), status: 'completed', terminationState: 'confirmed', validationId: `old-validation-${task.id}` })),
    transactionEvents: completed.map(task => ({ type: 'task_completed', taskId: task.id, attemptId: task.attemptId,
      payload: { candidateCommit: task.candidateCommit, validationId: `old-validation-${task.id}` } })),
  };
}

function descriptor(graph = failedGraph()) {
  return { executionId: 'old-execution', outcomeHash: H('e'), tasks: completedSerialPrefix(graph, tasks).map(completedPrefixTask) };
}

async function taskRun(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'task-prefix-'));
  const filename = path.join(root, 'tasks.sqlite'), store = openTaskStore({ filename, now: () => 1000 });
  t.after(async () => {
    store.close();
    const relative = path.relative(path.resolve(os.tmpdir()), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative) && path.basename(root).startsWith('task-prefix-'));
    await rm(root, { recursive: true, force: true });
  });
  store.control.createRun({ projectId: 'project', runId: 'new-run', projectRevision: H('1'), specRevision: H('2'), planRevision: H('3'),
    deadlineAt: 61_000, budget: { calls: 10, tokens: 1000 }, tasks });
  return { store, filename };
}

function countExecutionRows(filename) {
  const reader = new DatabaseSync(filename, { readOnly: true });
  try {
    return Object.fromEntries(['attempts', 'publications', 'validations', 'reservations', 'settlements'].map(table =>
      [table, reader.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count]));
  } finally { reader.close(); }
}

const emptyExecutionRows = { attempts: 0, publications: 0, validations: 0, reservations: 0, settlements: 0 };

test('only the first unfinished task can claim a lease after durable prefix import, with no imported attempts or charges', async t => {
  const { store, filename } = await taskRun(t), prefix = descriptor();
  const originalBudget = store.query.getRun('new-run').budget;
  assert.deepEqual(store.control.reuseCompletedPrefix({ runId: 'new-run', expectedVersion: 1, descriptor: prefix }), ['A', 'B']);
  assert.deepEqual(tasks.map(task => store.query.getTask('new-run', task.id).status), ['completed', 'completed', 'pending']);
  assert.equal(store.query.getTask('new-run', 'B').baseCommit, prefix.tasks[1].baseCommit);
  assert.deepEqual(store.query.getRun('new-run').budget, originalBudget);
  assert.deepEqual(store.query.listAttempts('new-run'), []);
  assert.deepEqual(countExecutionRows(filename), emptyExecutionRows);
  const imports = store.query.events({ runId: 'new-run' }).events.filter(event => event.type === 'historical_dependency_reused');
  assert.deepEqual(imports.map(event => [event.taskId, event.attemptId, event.payload.sourceAttemptId, event.payload.candidateCommit]),
    prefix.tasks.map(item => [item.taskId, null, item.attemptId, item.candidateCommit]));
  for (const taskId of ['A', 'B']) assert.equal(store.worker.claim({ runId: 'new-run', workerId: 'worker', taskId }), null);
  store.control.bindTaskBase({ runId: 'new-run', taskId: 'FINAL', expectedVersion: 1, baseCommit: prefix.tasks.at(-1).candidateCommit, evidenceId: 'prefix-head' });
  const { lease } = store.worker.claim({ runId: 'new-run', workerId: 'worker' });
  assert.equal(lease.taskId, 'FINAL');
  assert.equal(lease.baseCommit, C('3'));
  assert.deepEqual(store.query.listAttempts('new-run').map(attempt => attempt.taskId), ['FINAL']);
});

test('a wrong manifest on the second imported task rolls back the full transaction and historical events', async t => {
  const { store, filename } = await taskRun(t), prefix = descriptor();
  const mismatched = structuredClone(prefix);
  mismatched.tasks[1].manifestHash = H('f');
  const before = store.query.events({ runId: 'new-run' });
  assert.throws(() => store.control.reuseCompletedPrefix({ runId: 'new-run', expectedVersion: 1, descriptor: mismatched }), { code: 'invalid_receipt' });
  assert.deepEqual(tasks.map(task => store.query.getTask('new-run', task.id).status), ['pending', 'pending', 'pending']);
  assert.deepEqual(store.query.events({ runId: 'new-run' }), before);
  assert.deepEqual(countExecutionRows(filename), emptyExecutionRows);
  assert.deepEqual(store.control.reuseCompletedPrefix({ runId: 'new-run', expectedVersion: 1, descriptor: prefix }), ['A', 'B']);
});

test('the shape checks require a strict serial prefix, its original completion event and its unchanged Git chain', () => {
  const graph = failedGraph(), prefix = descriptor(graph);
  assert.deepEqual(orderedSerialTasks(tasks.toReversed()).map(task => task.id), ['A', 'B', 'FINAL']);
  assert.deepEqual(inspectCompletedPrefixDescriptor(prefix, tasks), prefix);
  const forked = [tasks[0], tasks[1], { ...tasks[2], dependsOn: ['A'] }];
  assert.deepEqual(orderedSerialTasks(forked), []);
  assert.deepEqual(completedSerialPrefix(graph, forked), []);
  assert.throws(() => inspectCompletedPrefixDescriptor(prefix, forked));
  const broken = structuredClone(prefix);
  broken.tasks[1].baseCommit = C('f');
  assert.throws(() => inspectCompletedPrefixDescriptor(broken, tasks));
  for (const mutate of [
    copy => { copy.tasks[1].record.initialSource.sourceHash = H('f'); },
    copy => { copy.attempts[1].terminationState = 'unknown'; },
    copy => { copy.transactionEvents[1].payload.validationId = 'wrong-receipt'; },
    copy => { copy.batches[1].candidateCommit = C('f'); },
  ]) {
    const copy = structuredClone(graph); mutate(copy);
    assert.deepEqual(completedSerialPrefix(copy, tasks), []);
  }
});
