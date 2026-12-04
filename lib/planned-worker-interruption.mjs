import { createHash } from 'node:crypto';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { inspectPlannedSource } from './planned-source.mjs';
import { assertCompiledManifest, compileTaskManifest } from './verification-contract.mjs';
import { WORKER_HASH, workerHash, workerNeed } from './planned-worker-contract.mjs';
import { confirmWorkerExit, readSignedWorkerAuthorization } from './planned-worker-seals.mjs';

const permits = new WeakMap();
const unknownUsage = { inputTokens: null, outputTokens: null };
const callIdentity = ['id', 'role', 'attempt', 'projectId', 'runId', 'taskId', 'attemptId', 'specRevision', 'planRevision', 'manifestHash', 'inputSourceHash'];
const need = ok => workerNeed(ok, 'worker_interruption_evidence_changed');
const omit = (object, keys) => Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));
const equalPath = (a, b) => path.relative(a, b) === '';
const knownUsage = usage => [usage?.inputTokens, usage?.outputTokens].every(value => Number.isSafeInteger(value) && value >= 0);
const priorEntries = (before, after) => Array.isArray(before) && Array.isArray(after) && same(before, after.slice(0, before.length));

function verifyFinishedCandidate({ graph, snapshot, task, old, lastCall, grant, manifest }) {
  const record = task.record, previous = old.record;
  const version = record.versions.at(-1), definition = compileTaskManifest({ manifest, taskId: task.id, tasks: grant.task.tasks });
  const batch = graph.batches.at(-1), priorBatch = snapshot.batches.at(-1);
  const total = journal => journal.reduce(({ inputTokens, outputTokens }, call) => ({
    inputTokens: inputTokens + call.usage.inputTokens, outputTokens: outputTokens + call.usage.outputTokens,
  }), { inputTokens: 0, outputTokens: 0 });
  need(knownUsage(graph.usage) && knownUsage(record.usage) && graph.modelCalls.every(call => knownUsage(call.usage))
    && same(graph.usage, total(graph.modelCalls)) && same(record.usage, total(record.modelCalls))
    && lastCall.role === 'coding' && lastCall.finishReason === 'stop' && lastCall.errorCode === null
    && lastCall.requestState === 'completed' && record.modelCalls.at(-1)?.id === lastCall.id
    && record.totalModelCalls === record.modelCalls.length && record.totalModelCalls === previous.modelCalls.length + 1
    && record.status === 'failed' && record.errorCode === 'execution_failed' && record.acceptanceStatus === 'not_checked'
    && record.taskExecution?.integration === false && record.taskExecution.taskId === task.id
    && record.attemptId === task.attemptId && record.taskExecution.attemptId === task.attemptId
    && record.baseCommit === task.baseCommit && record.baseCommit === previous.baseCommit
    && record.manifestHash === definition.manifestHash && record.taskExecution.taskSetHash === definition.taskSetHash
    && record.taskExecution.taskDefinitionHash === definition.executionScope.taskDefinitionHash
    && same(task.writePaths, grant.task.tasks.find(item => item.id === task.id)?.writePaths)
    && same(record.writablePaths, previous.writablePaths)
    && task.candidateCommit === record.candidateCommit && version?.commit === record.candidateCommit
    && version?.attempt === lastCall.attempt && version.selfCheck?.status === 'passed' && version.acceptance === null
    && previous.versions.length + 1 === record.versions.length && priorEntries(previous.versions, record.versions)
    && priorEntries(previous.modelCalls, record.modelCalls) && priorEntries(previous.events, record.events)
    && priorEntries(previous.gitCommands, record.gitCommands));
  const changes = ['status', 'finishedAt', 'modelCalls', 'totalModelCalls', 'usage', 'versions', 'events',
    'gitCommands', 'candidateCommit', 'diff', 'error', 'errorCode', 'terminationConfirmed'];
  need(same(omit(record, changes), omit(previous, changes))
    && graph.batches.length === snapshot.batches.length && same(graph.batches.slice(0, -1), snapshot.batches.slice(0, -1))
    && batch.status === 'failed' && priorBatch.status === 'running' && same(batch.taskIds, [task.id])
    && batch.baseCommit === task.baseCommit && Number.isFinite(Date.parse(batch.finishedAt))
    && same(omit(batch, ['status', 'finishedAt']), omit(priorBatch, ['status', 'finishedAt'])));
}

async function privateJson(root, filename, maxBytes, receiptHash) {
  const relative = path.relative(root, filename);
  need(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
  let parent = root;
  for (const part of path.dirname(relative).split(path.sep).filter(item => item !== '.')) {
    parent = path.join(parent, part);
    const stat = await lstat(parent);
    need(stat.isDirectory() && !stat.isSymbolicLink() && equalPath(await realpath(parent), parent));
  }
  const before = await lstat(filename, { bigint: true });
  need(before.isFile() && !before.isSymbolicLink() && before.nlink === 1n && before.size <= maxBytes && equalPath(await realpath(filename), filename));
  const fd = await open(filename, 'r');
  try {
    const actual = await fd.stat({ bigint: true });
    need(actual.dev === before.dev && actual.ino === before.ino && actual.nlink === 1n && actual.size === before.size);
    const bytes = await fd.readFile(), after = await lstat(filename, { bigint: true });
    need(after.dev === actual.dev && after.ino === actual.ino && after.nlink === 1n && after.mtimeNs === before.mtimeNs && bytes.length === Number(before.size));
    if (receiptHash) need(createHash('sha256').update(bytes).digest('hex') === receiptHash);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } finally { await fd.close(); }
}

/** Compare the local failed graph to the controller observation and independent dispatch journal. */
export async function inspectInterruptedGraphFiles({ jobDir, snapshot, journal, grant, manifest }) {
  const graphPath = snapshot?.reportPath;
  need(typeof graphPath === 'string' && /^task-run-[A-Za-z0-9]+[\\/]task-execution\.json$/u.test(path.relative(jobDir, graphPath)));
  const graph = await privateJson(jobDir, graphPath, 32 * 1024 * 1024);
  need(graph.profileId === 'planned-task-run-v1' && graph.status === 'failed' && graph.terminationConfirmed === true && graph.finishedAt
    && snapshot.status === 'running' && graph.manifestHash === grant.definition.manifestHash
    && ['projectId', 'runId', 'planRevision', 'specRevision'].every(k => graph[k] === grant.binding[k])
    && same(omit(graph, ['status', 'terminationConfirmed', 'finishedAt', 'tasks', 'batches', 'totalModelCalls', 'modelCalls', 'usage', 'error', 'transaction', 'attempts', 'transactionEvents']),
      omit(snapshot, ['status', 'terminationConfirmed', 'finishedAt', 'tasks', 'batches', 'totalModelCalls', 'modelCalls', 'usage', 'error', 'transaction', 'attempts', 'transactionEvents'])));
  const active = snapshot.tasks.filter(t => t.status === 'running');
  const unreceipted = journal.filter(call => call.state === 'unknown');
  const unknown = unreceipted[0], lastCall = graph.modelCalls.at(-1);
  need(active.length === 1 && graph.tasks.length === snapshot.tasks.length && graph.totalModelCalls === journal.length
    && graph.totalModelCalls === graph.modelCalls.length && graph.totalModelCalls === snapshot.totalModelCalls + 1 && graph.totalModelCalls <= grant.budget.maxModelCalls
    && same(snapshot.modelCalls, graph.modelCalls.slice(0, -1)) && unreceipted.length <= 1
    && journal.every(c => ['receipt_complete', 'unknown'].includes(c.state)));
  if (unknown) need(same(graph.usage, unknownUsage) && unknown.call_id === lastCall.id
    && same(unknown.usage, unknownUsage) && unknown.receipt_hash === null);
  else need(manifest && journal.at(-1)?.call_id === lastCall.id);
  const byId = new Map(journal.map(c => [c.call_id, c])), seen = new Set(), dirs = new Set();
  const graphRoot = path.dirname(graphPath);
  for (const [index, task] of graph.tasks.entries()) {
    const old = snapshot.tasks[index];
    need(task.id === old.id && !task.history?.length && !old.history?.length);
    if (old.id !== active[0].id) need(same(old, task) && ['completed', 'pending'].includes(task.status));
    else {
      need(task.status === 'failed' && same(omit(task, ['record','status','candidateCommit']), omit(old, ['record','status','candidateCommit'])));
      if (unknown) {
        need(task.candidateCommit === old.record?.candidateCommit && task.record?.errorCode === 'receipt_failed'
          && task.record.modelCalls.at(-1)?.id === unknown.call_id && same(task.record.modelCalls.slice(0,-1), old.record?.modelCalls));
        const changes = ['status','finishedAt','modelCalls','totalModelCalls','usage','error','errorCode','terminationConfirmed'];
        need(same(omit(task.record, changes), omit(old.record, changes)) && same(task.record.usage, unknownUsage));
      } else verifyFinishedCandidate({ graph, snapshot, task, old, lastCall, grant, manifest });
    }
    if (!task.record) { need(task.status === 'pending'); continue; }
    const record = task.record, dir = path.dirname(record.reportPath);
    need(record.terminationConfirmed === true && record.taskId === task.id && equalPath(path.dirname(dir), graphRoot)
      && /^planned-web-[A-Za-z0-9]+$/u.test(path.basename(dir)) && path.basename(record.reportPath) === 'execution.json' && !dirs.has(path.basename(dir))
      && same(await privateJson(jobDir, record.reportPath, 32 * 1024 * 1024), record));
    dirs.add(path.basename(dir));
    const evidenceNames = new Set();
    for (const call of record.modelCalls) {
      const item = byId.get(call.id);
      need(item && !seen.has(call.id) && same(call, graph.modelCalls.find(c => c.id === call.id)) && call.kind === 'model' && call.dispatched === true
        && call.terminationConfirmed === true && Object.keys(item.identity).length === callIdentity.length
        && callIdentity.every(k => Object.hasOwn(item.identity, k) && item.identity[k] === call[k]) && same(item.usage, call.usage));
      seen.add(call.id);
      if (item.state === 'unknown') { need(!call.receiptConfirmed && !call.receiptHash && !call.receiptPath && call.errorCode === 'receipt_failed'); continue; }
      const name = `model-${call.role}-${call.attempt}.json`;
      need(WORKER_HASH.test(item.receipt_hash) && call.receiptConfirmed && call.receiptHash === item.receipt_hash && equalPath(call.receiptPath, path.join(dir, name)));
      const receipt = await privateJson(jobDir, call.receiptPath, 2 * 1024 * 1024, item.receipt_hash);
      need(receipt.model === call.model && receipt.finishReason === call.finishReason && same(receipt.usage, call.usage));
      evidenceNames.add(name);
    }
    for (const cmd of record.gitCommands) need(cmd.terminationConfirmed === true);
    for (const v of record.versions) for (const report of [v.selfCheck, v.acceptance?.test, v.acceptance?.browser].filter(Boolean)) {
      need(['passed','failed'].includes(report.status) && report.terminationConfirmed === true && equalPath(path.dirname(report.workspace),dir)
        && report.binding?.candidateCommit === v.commit && report.sourceHash === v.sourceHash && report.manifestHash === record.manifestHash && report.processes?.length);
      for (const proc of report.processes) need(proc.terminationConfirmed === true && proc.status === 'stopped' && proc.exitCode === 0
        && (proc.kind === 'browser' ? report.browser?.closed === true : proc.stopAcknowledged === true && proc.sourceUnchanged === true));
      evidenceNames.add(path.basename(report.workspace));
    }
    const actual = await readdir(dir);
    need(actual.every(name => ['workspace','execution.json'].includes(name) || evidenceNames.has(name)) && [...evidenceNames].every(name => actual.includes(name)));
  }
  need(seen.size === journal.length && (await readdir(graphRoot)).filter(name => name.startsWith('planned-web-')).every(name => dirs.has(name)));
  if (!unknown) {
    const record = graph.tasks.find(task => task.id === active[0].id).record;
    const writablePaths = [...new Set(grant.task.tasks.flatMap(task => task.writePaths))];
    try { await inspectPlannedSource({ rootDir: jobDir, reportPath: record.reportPath, binding: grant.binding, writablePaths, expectedRecord: record }); }
    catch (error) { if (error.reconciliationRequired) throw error; need(false); }
  }
  return { graph, unknownCallIds: unknown ? [unknown.call_id] : [] };
}

export async function verifyInterruptedWorker({ store, jobId, snapshot, manifest, assertCurrent }) {
  const job = store.get(jobId), grant = readSignedWorkerAuthorization(store,jobId);
  need(job?.status === 'reconciliation_required' && !job.result && job.active && job.active_generation === 1 && !store.consumption(jobId)
    && grant.mode === 'graph' && grant.budget.maxModelCalls === job.max_calls && manifest.manifestHash === grant.definition.manifestHash && assertCurrent() === true);
  assertCompiledManifest(manifest, Object.fromEntries(['projectId','runId','specRevision','planRevision'].map(k=>[k,grant.binding[k]])));
  const exit = await confirmWorkerExit({store,jobId,generation:1}), journal = store.calls(jobId);
  need(same(store.lastObservedWorkerSnapshot(jobId), snapshot));
  const {graph, unknownCallIds} = await inspectInterruptedGraphFiles({jobDir: store.jobDirectory(jobId,{create:false}), snapshot, journal, grant, manifest});
  need(assertCurrent() === true);
  const body = {version:1,purpose:'taskflow/verified-local-interruption/v1',jobId,executionId:grant.executionId,grantHash:job.grant_hash,
    manifestHash:manifest.manifestHash,registrationHash:workerHash(job.registration),exitHash:workerHash(exit),journalHash:workerHash(journal),snapshotHash:workerHash(snapshot),graphHash:workerHash(graph),unknownCallIds,
    settlement:{actualCalls:graph.totalModelCalls,usage:graph.usage,releasedReservation:job.max_calls,localTerminationConfirmed:true}};
  const permit = Object.freeze({kind:'verified_local_interruption'});
  permits.set(permit,{store,jobId,body,graph,assertCurrent});
  return permit;
}

export function assertInterruptedWorker(permit,store,jobId) {
  const proof=permits.get(permit);
  need(proof?.store===store && proof.jobId===jobId && proof.assertCurrent()===true && workerHash(store.calls(jobId))===proof.body.journalHash
    && workerHash(store.get(jobId)?.registration)===proof.body.registrationHash && workerHash(store.observedWorkerExit(jobId,1))===proof.body.exitHash);
  return {body:proof.body, graph:proof.graph};
}
