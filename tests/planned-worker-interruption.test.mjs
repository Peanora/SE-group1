import { writeInterruptedWorkerFixture } from './fixtures/planned-worker-interruption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { preflightPlannedTasks } from '../scripts/check-planned-tasks.mjs';
import { workerHash } from '../lib/planned-worker-contract.mjs';
import { openPlannedWorkerStore } from '../lib/planned-worker-store.mjs';
import { inspectInterruptedGraphFiles, verifyInterruptedWorker } from '../lib/planned-worker-interruption.mjs';
import { compileTaskManifest } from '../lib/verification-contract.mjs';
import { applyProjectFiles, validateProjectFiles } from '../lib/project-files.mjs';
import { installWebShell } from '../lib/web-delivery.mjs';

test('registered worker interruption settles a local graph once without inventing its missing receipt or software acceptance', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'worker-interruption-test-'));
  const store = openPlannedWorkerStore({ rootDir: dir });
  t.after(async () => { store.close(); assert.equal(path.dirname(dir), path.resolve(tmpdir())); await rm(dir, {recursive:true,force:true}); });
  const {manifest,task,binding} = await preflightPlannedTasks();
  const jobId = 'registered-worker', executionId = 'service-execution';
  const {snapshot,graph,unknown,unknownUsage,receiptPath,receipt,workspace} = await writeInterruptedWorkerFixture({store,manifest,task,binding,jobId,executionId});
  const options={store,jobId,snapshot,manifest,assertCurrent:()=>true};
  await writeFile(receiptPath,receipt+' ');
  await assert.rejects(verifyInterruptedWorker(options),{code:'worker_interruption_evidence_changed'});
  assert.equal(store.get(jobId).active,1);assert.equal(store.consumption(jobId),null);
  await writeFile(receiptPath,receipt);await mkdir(path.join(workspace,'browser-scenario-unaccounted'));
  await assert.rejects(verifyInterruptedWorker(options),{code:'worker_interruption_evidence_changed'});
  await rm(path.join(workspace,'browser-scenario-unaccounted'),{recursive:true});
  await assert.rejects(verifyInterruptedWorker({...options,snapshot:{...snapshot,totalModelCalls:0}}),{code:'worker_interruption_evidence_changed'});
  const permit=await verifyInterruptedWorker(options), proof=await store.settleInterruptedWorker(jobId,permit);
  assert.deepEqual(await store.settleInterruptedWorker(jobId,permit),proof);
  assert.deepEqual(store.interruptedOutcome(jobId),proof);assert.equal(proof.body.graphHash,workerHash(graph));
  assert.deepEqual(proof.body.unknownCallIds,[unknown.id]);assert.equal(proof.body.settlement.actualCalls,2);assert.deepEqual(proof.body.settlement.usage,unknownUsage);
  assert.equal(store.get(jobId).result.outcome,undefined);assert.equal(store.get(jobId).result.envelope,undefined);
  assert.equal(store.calls(jobId).at(-1).state,'unknown');assert.equal(store.hasActivity(binding.projectId),false);
  const db=new DatabaseSync(path.join(dir,'workers.sqlite'));
  try { db.prepare("UPDATE calls SET state='not_dispatched' WHERE job_id=? AND call_id=?").run(jobId,unknown.id); } finally { db.close(); }
  assert.throws(()=>store.interruptedOutcome(jobId),{code:'worker_interruption_evidence_changed'});
});

test('a settled coding receipt and verified Git candidate retain known usage without passing acceptance', async t => {
  const jobDir = await mkdtemp(path.join(tmpdir(), 'worker-interruption-known-'));
  t.after(async () => {
    assert.equal(path.dirname(jobDir), path.resolve(tmpdir()));
    await rm(jobDir, { recursive: true, force: true });
  });
  const { manifest, task, binding } = await preflightPlannedTasks();
  const { id: taskId, writePaths } = task.tasks[0];
  const scoped = compileTaskManifest({ manifest, taskId, tasks: task.tasks });
  const taskRun = path.join(jobDir, 'task-run-known'), dir = path.join(taskRun, 'planned-web-known');
  const workspace = path.join(dir, 'workspace'), sandbox = path.join(dir, 'http-scenarios-known');
  await mkdir(workspace, { recursive: true });
  await mkdir(sandbox);
  const shell = await installWebShell({ workspace });
  const gitConfig = path.join(workspace, '.platform', 'gitconfig');
  await mkdir(path.dirname(gitConfig), { recursive: true });
  await writeFile(gitConfig, '');
  const git = args => execFileSync('git', ['-c', 'user.name=Worker test', '-c', 'user.email=worker@localhost',
    '-c', 'core.hooksPath=.platform/no-hooks', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', ...args], {
    cwd: workspace, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitConfig, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
  git(['init', '--quiet']);
  git(['add', '--', '.']);
  git(['commit', '--quiet', '-m', 'base']);
  const baseCommit = git(['rev-parse', 'HEAD']);
  const files = validateProjectFiles([{ path: writePaths[0], content: 'export const fixture = 1;\n' }]);
  await applyProjectFiles({ workspace, files });
  git(['add', '--', files[0].path]);
  git(['commit', '--quiet', '-m', 'candidate: planned attempt 1']);
  const commit = git(['rev-parse', 'HEAD']);
  const digest = value => createHash('sha256').update(value).digest('hex');
  const sourceHash = digest(JSON.stringify(files));
  const reportPath = path.join(dir, 'execution.json'), receiptPath = path.join(dir, 'model-coding-1.json');
  const identity = { ...binding, taskId, attemptId: 'attempt', manifestHash: scoped.manifestHash };
  const usage = { inputTokens: 12, outputTokens: 8 };
  const receipt = JSON.stringify({ model: 'fixture', finishReason: 'stop', usage, content: JSON.stringify({ files }) });
  const callIdentity = { id: 'coding-call', role: 'coding', attempt: 1, ...identity, inputSourceHash: digest('[]') };
  const call = { ...callIdentity, candidateCommit: null, kind: 'model', model: 'fixture', finishReason: 'stop', requestState: 'completed',
    errorCode: null, receiptConfirmed: true, receiptHash: digest(receipt), receiptPath, usage, terminationConfirmed: true, dispatched: true };
  const running = { ...identity, profileId: 'planned-web-v1', providerKind: 'model', reviewerKind: 'model', status: 'generating',
    reportPath, workspace, shellHash: shell.hash, baseCommit, candidateCommit: null, events: [], gitCommands: [], versions: [], modelCalls: [],
    totalModelCalls: 0, taskExecution: { taskId, attemptId: 'attempt', integration: false, taskSetHash: scoped.taskSetHash,
      taskDefinitionHash: scoped.executionScope.taskDefinitionHash }, writablePaths: writePaths, acceptanceStatus: 'not_checked' };
  const finishedAt = new Date().toISOString();
  const record = { ...running, status: 'failed', finishedAt, candidateCommit: commit, totalModelCalls: 1, modelCalls: [call], usage,
    errorCode: 'execution_failed', terminationConfirmed: true, versions: [{ attempt: 1, commit, sourceHash, acceptance: null, selfCheck: {
      status: 'passed', terminationConfirmed: true, sourceHash, manifestHash: scoped.manifestHash, workspace: sandbox,
      binding: { ...identity, candidateCommit: commit, sourceHash },
      processes: [{ status: 'stopped', exitCode: 0, terminationConfirmed: true, stopAcknowledged: true, sourceUnchanged: true }],
    } }] };
  const active = { id: taskId, status: 'running', attemptId: 'attempt', writePaths, baseCommit, candidateCommit: null, record: running };
  const batch = { taskIds: [taskId], baseCommit, status: 'running', finishedAt: null };
  const snapshot = { ...binding, profileId: 'planned-task-run-v1', reportPath: path.join(taskRun, 'task-execution.json'),
    manifestHash: manifest.manifestHash, status: 'running', modelCalls: [], totalModelCalls: 0, batches: [batch],
    tasks: [active, ...task.tasks.slice(1).map(item => ({ id: item.id, status: 'pending' }))] };
  const graph = { ...snapshot, status: 'failed', terminationConfirmed: true, finishedAt, modelCalls: [call], totalModelCalls: 1, usage,
    batches: [{ ...batch, status: 'failed', finishedAt }], tasks: [{ ...active, status: 'failed', candidateCommit: commit, record }, ...snapshot.tasks.slice(1)] };
  const journal = [{ call_id: call.id, identity: callIdentity, state: 'receipt_complete', receipt_hash: digest(receipt), usage }];
  await writeFile(snapshot.reportPath, JSON.stringify(graph));
  await writeFile(reportPath, JSON.stringify(record));
  await writeFile(receiptPath, receipt);
  const options = { jobDir, snapshot, journal, grant: { binding, task, definition: manifest, budget: { maxModelCalls: 2 } }, manifest };
  assert.deepEqual(await inspectInterruptedGraphFiles(options), { graph, unknownCallIds: [] });
  await writeFile(receiptPath, receipt + ' ');
  await assert.rejects(inspectInterruptedGraphFiles(options), { code: 'worker_interruption_evidence_changed' });
  await writeFile(receiptPath, receipt);
  await writeFile(path.join(workspace, files[0].path), 'export const fixture = 2;\n');
  await assert.rejects(inspectInterruptedGraphFiles(options), { code: 'worker_interruption_evidence_changed' });
});
