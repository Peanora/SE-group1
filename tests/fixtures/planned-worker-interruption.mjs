import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createApprovedWorkerJob, workerBootstrapNonce } from '../../lib/planned-worker-contract.mjs';

export async function writeInterruptedWorkerFixture({ store, manifest, task, binding, jobId, executionId, proposalId = 'proposal',
  revision = 'a'.repeat(64), contextHash = 'b'.repeat(64), engineeringHash = 'c'.repeat(64), sourceRevision = 'd'.repeat(64), sourceGeneration = 0 }) {
  const job = createApprovedWorkerJob({ manifest, task, binding, jobId, executionId, proposalId, revision, contextHash, engineeringHash,
    sourceRevision, sourceGeneration, rootIdentity: store.identity, configRevision: 'e'.repeat(64), deadlineAt: Date.now() + 60000, assertCurrent: () => true });
  const envelope = store.signAuthorization(job);
  store.reserve(job, envelope);
  store.markDispatch(jobId);
  const exited = spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
  assert.equal(exited.status, 0);
  const registration = { instanceId: 'one', generation: 1, publicKey: 'test', endpoint: 'test-local', pid: exited.pid };
  const lease = store.claim(jobId, workerBootstrapNonce(job), registration);
  const event = store.event(lease, { type: 'registered', instanceId: registration.instanceId });
  store.observeEvents(jobId, event.seq, event.hash);

  const taskRoot = path.join(store.jobDirectory(jobId), 'task-run-example');
  const workspace = path.join(taskRoot, 'planned-web-example'), testRoot = path.join(workspace, 'http-scenarios-test');
  await mkdir(testRoot, { recursive: true });
  const reportPath = path.join(workspace, 'execution.json'), receiptPath = path.join(workspace, 'model-coding-1.json');
  const graphPath = path.join(taskRoot, 'task-execution.json'), taskId = task.tasks[0].id;
  const knownUsage = { inputTokens: 12, outputTokens: 8 }, unknownUsage = { inputTokens: null, outputTokens: null };
  const receipt = JSON.stringify({ model: 'fixture', finishReason: 'stop', usage: knownUsage, content: 'fixture' });
  const receiptHash = createHash('sha256').update(receipt).digest('hex');
  const base = { ...manifest.binding, manifestHash: manifest.manifestHash, taskId, attemptId: 'attempt', role: 'coding', kind: 'model',
    dispatched: true, terminationConfirmed: true, inputSourceHash: 'a'.repeat(64) };
  const first = { ...base, id: 'first', attempt: 1, receiptConfirmed: true, receiptHash, receiptPath, model: 'fixture', finishReason: 'stop', usage: knownUsage };
  const unknown = { ...base, id: 'unconfirmed', attempt: 2, receiptConfirmed: false, usage: unknownUsage, errorCode: 'receipt_failed' };
  for (const call of [first, unknown]) {
    store.callIntent(lease, call);
    store.callReceipt(lease, call);
  }

  const version = { commit: 'c'.repeat(40), sourceHash: 'a'.repeat(64) };
  version.selfCheck = { status: 'passed', terminationConfirmed: true, binding: { candidateCommit: version.commit }, manifestHash: manifest.manifestHash,
    sourceHash: version.sourceHash, workspace: testRoot, processes: [{ kind: 'runtime', status: 'stopped', terminationConfirmed: true, stopAcknowledged: true, sourceUnchanged: true, exitCode: 0 }] };
  const running = { events: [], taskId, reportPath, manifestHash: manifest.manifestHash, status: 'generating', modelCalls: [first],
    terminationConfirmed: false, totalModelCalls: 1, versions: [version], gitCommands: [], candidateCommit: version.commit };
  const finished = { ...running, status: 'failed', modelCalls: [first, unknown], totalModelCalls: 2, usage: unknownUsage, errorCode: 'receipt_failed', terminationConfirmed: true };
  const active = { id: taskId, status: 'running', record: running };
  const snapshot = { ...manifest.binding, profileId: 'planned-task-run-v1', status: 'running', manifestHash: manifest.manifestHash,
    reportPath: graphPath, modelCalls: [first], totalModelCalls: 1, events: [], tasks: [active, ...task.tasks.slice(1).map(t => ({ id: t.id, status: 'pending' }))] };
  const graph = { ...snapshot, status: 'failed', terminationConfirmed: true, finishedAt: new Date().toISOString(), modelCalls: [first, unknown], totalModelCalls: 2,
    usage: unknownUsage, tasks: [{ ...active, status: 'failed', candidateCommit: version.commit, record: finished }, ...snapshot.tasks.slice(1)] };
  await writeFile(graphPath, JSON.stringify(graph));
  await writeFile(reportPath, JSON.stringify(finished));
  await writeFile(receiptPath, receipt);
  const controllerId = 'controller', acquired = store.acquire(jobId, controllerId);
  const command = { controllerId, epoch: acquired.epoch, requestId: 'observe', seq: 1 };
  store.command(jobId, command);
  store.acknowledge(jobId, command, { job: store.get(jobId), snapshot });
  store.markUnknown(jobId);
  return { snapshot, graph, unknown, unknownUsage, receiptPath, receipt, workspace, grantHash: store.get(jobId).grant_hash };
}
