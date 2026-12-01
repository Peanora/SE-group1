import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { preflightPlannedTasks } from '../scripts/check-planned-tasks.mjs';
import { createApprovedWorkerJob, workerBootstrapNonce, workerHash } from '../lib/planned-worker-contract.mjs';
import { openPlannedWorkerStore } from '../lib/planned-worker-store.mjs';
import { verifyInterruptedWorker } from '../lib/planned-worker-interruption.mjs';

test('registered worker interruption settles a local graph once without inventing its missing receipt or software acceptance', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'worker-interruption-test-'));
  const store = openPlannedWorkerStore({ rootDir: dir });
  t.after(async () => { store.close(); assert.equal(path.dirname(dir), path.resolve(tmpdir())); await rm(dir, {recursive:true,force:true}); });
  const {manifest,task,binding} = await preflightPlannedTasks();
  const jobId = 'registered-worker', executionId = 'service-execution';
  const job = createApprovedWorkerJob({manifest,task,binding,jobId,executionId,proposalId:'proposal',revision:'a'.repeat(64),contextHash:'b'.repeat(64),
    engineeringHash:'c'.repeat(64),sourceRevision:'d'.repeat(64),sourceGeneration:0,rootIdentity:store.identity,configRevision:'e'.repeat(64),deadlineAt:Date.now()+60000,assertCurrent:()=>true});
  const envelope=store.signAuthorization(job); store.reserve(job,envelope); store.markDispatch(jobId);
  const exited = spawnSync(process.execPath,['-e',''],{windowsHide:true}); assert.equal(exited.status,0);
  const registration = {instanceId:'one',generation:1,publicKey:'test',endpoint:'test-local',pid:exited.pid};
  const lease=store.claim(jobId,workerBootstrapNonce(job),registration);
  const event=store.event(lease,{type:'registered',instanceId:registration.instanceId}); store.observeEvents(jobId,event.seq,event.hash);
  const taskRoot=path.join(store.jobDirectory(jobId),'task-run-example'), workspace=path.join(taskRoot,'planned-web-example'), testRoot=path.join(workspace,'http-scenarios-test');
  await mkdir(testRoot,{recursive:true});
  const reportPath=path.join(workspace,'execution.json'), receiptPath=path.join(workspace,'model-coding-1.json'), graphPath=path.join(taskRoot,'task-execution.json');
  const knownUsage={inputTokens:12,outputTokens:8}, unknownUsage={inputTokens:null,outputTokens:null};
  const receipt=JSON.stringify({model:'fixture',finishReason:'stop',usage:knownUsage,content:'fixture'}), receiptHash=createHash('sha256').update(receipt).digest('hex');
  const taskId=task.tasks[0].id, base={...manifest.binding,manifestHash:manifest.manifestHash,taskId,attemptId:'attempt',role:'coding',kind:'model',dispatched:true,terminationConfirmed:true,inputSourceHash:'a'.repeat(64)};
  const first={...base,id:'first',attempt:1,receiptConfirmed:true,receiptHash,receiptPath,model:'fixture',finishReason:'stop',usage:knownUsage};
  const unknown={...base,id:'unconfirmed',attempt:2,receiptConfirmed:false,usage:unknownUsage,errorCode:'receipt_failed'};
  for (const c of [first,unknown]) {store.callIntent(lease,c);store.callReceipt(lease,c);}
  const version={commit:'c'.repeat(40),sourceHash:'a'.repeat(64)};
  version.selfCheck={status:'passed',terminationConfirmed:true,binding:{candidateCommit:version.commit},manifestHash:manifest.manifestHash,sourceHash:version.sourceHash,
    workspace:testRoot,processes:[{kind:'runtime',status:'stopped',terminationConfirmed:true,stopAcknowledged:true,sourceUnchanged:true,exitCode:0}]};
  const running={taskId,reportPath,manifestHash:manifest.manifestHash,status:'generating',modelCalls:[first],terminationConfirmed:false,totalModelCalls:1,versions:[version],gitCommands:[],candidateCommit:version.commit};
  const finished={...running,status:'failed',modelCalls:[first,unknown],totalModelCalls:2,usage:unknownUsage,errorCode:'receipt_failed',terminationConfirmed:true};
  const active={id:taskId,status:'running',record:running};
  const snapshot={...manifest.binding,profileId:'planned-task-run-v1',status:'running',manifestHash:manifest.manifestHash,reportPath:graphPath,modelCalls:[first],totalModelCalls:1,tasks:[active]};
  const graph={...snapshot,status:'failed',terminationConfirmed:true,finishedAt:new Date().toISOString(),modelCalls:[first,unknown],totalModelCalls:2,usage:unknownUsage,
    tasks:[{...active,status:'failed',candidateCommit:version.commit,record:finished}]};
  await writeFile(graphPath,JSON.stringify(graph)); await writeFile(reportPath,JSON.stringify(finished)); await writeFile(receiptPath,receipt);
  const controllerId='controller', acquired=store.acquire(jobId,controllerId),command={controllerId,epoch:acquired.epoch,requestId:'observe',seq:1};
  store.command(jobId,command);store.acknowledge(jobId,command,{job:store.get(jobId),snapshot});store.markUnknown(jobId);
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
