import test from 'node:test';
import assert from 'node:assert/strict';
import {directRepair,goalCheckpoint} from '../lib/agentic/workflow/director.mjs';
import {advanceSupervisorHumanDecision,validateSupervisorAnswer} from '../lib/agentic/workflow/supervisor-human-gate.mjs';
import {supervisorArtifacts,supervisorCapabilities} from '../lib/agentic/workflow/supervisor-observations.mjs';

function fixture(enabled=true){
  const state={brownfield:{headCommitSha:'h1'},directorPending:['review','release'],directorRounds:{postCoding:1},
    followUpWaves:[{id:'W1',status:'completed'}],review:{verdict:'fail',candidateCommit:'h1'}};
  const run={id:'r',projectId:'p',executionMode:'brownfield',interactiveSupervisorHold:enabled,dispatchPolicy:'supervisor-v1',brownfieldState:state};
  const events=[];
  const engine={store:{getRun:()=>({run})},persistRun:async(p,id,mutate)=>mutate(run),emitSse:e=>events.push(e),
    inspectWorktree:async()=>({dirty:false,headCommitSha:'h1'})};
  const ctx={state,run,engine,events,runId:'r',projectId:'p',graph:{},requirements:'fix',ac:new AbortController(),
    tracer:{log(){},registerArtifact(){}},syncNow:async(status,id,fn)=>{run.status=status;fn(run);},
    guardedResolveLlm:()=>({chat:async()=>({content:JSON.stringify({action:'hold',reason:'clarify'})})})};
  return ctx;
}
const attempt=ctx=>directRepair(ctx,'review',{targetNodeId:'coding',occurrence:1},Error('bad'));
test('legacy hold throws and a failing review cannot be approved by the goal checkpoint',async()=>{
  const ctx=fixture(false);
  await assert.rejects(attempt(ctx),/主管保留现场：clarify/);
  await assert.rejects(goalCheckpoint(ctx),/评审/);
});
test('suspended repair survives serialization, requires token and clean HEAD, rejection consumes it',async()=>{
  const ctx=fixture();
  await attempt(ctx);
  const {engine,run}=ctx;
  assert.equal(ctx.terminalResult.status,'awaiting_human');
  assert.equal(ctx.events[0].data.status,'awaiting_human');
  const saved=JSON.parse(JSON.stringify(run));
  const input={action:'approve',challengeId:saved.pendingGateChallenge.challengeId};
  const {p}=validateSupervisorAnswer(saved,input);
  assert.equal(p.waveId,'W1');
  assert.deepEqual(p.pending,['review','release']);
  assert.equal(saved.brownfieldState.directorRounds.postCoding,1);
  assert.throws(()=>validateSupervisorAnswer(saved,{action:'approve'}),/更新/);
  engine.store.getRun=()=>({run:saved});
  engine.persistRun=async(p,id,mutate)=>mutate(saved);
  engine.inspectWorktree=async()=>({dirty:false,headCommitSha:'other'});
  await assert.rejects(advanceSupervisorHumanDecision(engine,'p','r',input),/工作树/);
  assert.equal(run.coordination.questions[0].answer,null);
  await advanceSupervisorHumanDecision(engine,'p','r',{...input,action:'reject'});
  assert.equal(saved.status,'stopped');
  assert.equal(saved.coordination.questions[0].answer.action,'reject');
  assert.throws(()=>validateSupervisorAnswer(saved,input),/更新/);
  assert.equal(run.brownfieldState.review.verdict,'fail');
});
test('observations are bounded and distinguish stale, unbound and missing evidence',()=>{
  const state={externalAssetCatalog:{totalAssets:3,categories:{trees:['private']}},brownfield:{testResult:{commitSha:'h1',stderr:'token=private'}},
    visualQa:{screenshots:[{meanLuma:20,path:'private'}]},mcpVerification:{candidateCommit:'h0',results:[]}};
  const ctx={state},rows=supervisorArtifacts(ctx,{commit:'h1'});
  assert.deepEqual([rows.test.status,rows.visual.status,rows.mcp.status,rows.browser.status],['current','unbound','stale','missing']);
  assert.equal(supervisorCapabilities(ctx).assets.count,3);
  assert.doesNotMatch(JSON.stringify([rows,supervisorCapabilities(ctx)]),/private/);
});
