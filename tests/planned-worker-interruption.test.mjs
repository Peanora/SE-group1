import { writeInterruptedWorkerFixture } from './fixtures/planned-worker-interruption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { preflightPlannedTasks } from '../scripts/check-planned-tasks.mjs';
import { workerHash } from '../lib/planned-worker-contract.mjs';
import { openPlannedWorkerStore } from '../lib/planned-worker-store.mjs';
import { verifyInterruptedWorker } from '../lib/planned-worker-interruption.mjs';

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
