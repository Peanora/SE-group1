import test from 'node:test';
import assert from 'node:assert/strict';
import { nextReadyBatch } from '../lib/agentic/parallel-coder.mjs';
import { operateTeam } from '../lib/agentic/workflow/company-supervisor.mjs';

const card=(id,owner=id,dependsOn=[])=>({id,owner,dependsOn,taskRole:'dev',writePaths:[id+'.js']});
async function schedule(tasks,width,options={}) {
  const batches=[], runs=[];
  const state={workers:[],receipts:[],fallbackIds:[],completedTaskIds:new Set()};
  const failure=await operateTeam({state,tasks,width,select:nextReadyBatch,
    conflict:(a,b)=>a.owner===b.owner || a.writePaths.some(p=>b.writePaths.includes(p)),
    dispatch:info=>batches.push(info.taskIds),save(){},cleanup(){},summary:w=>w,
    merge:()=>[],head:()=>String(runs.length),run:async t=>{
      runs.push(t);
      const error=options.block?.(t);
      return {taskId:t.id,status:error?'failed':'passed',error,receipts:[]};
    },...options});
  return {batches,runs,failure};
}

test('prefer the chain that gates downstream tasks over unrelated work',async()=>{
  const {batches}=await schedule([card('extra'),card('core'),card('ui','UI',['core']),card('end','QA',['ui'])],1);
  assert.deepEqual(batches[0],['core']);
});

test('count actual available seats and keep the original handoff',async()=>{
  const tasks=[card('seed','Bob'),card('a','Ada',['seed']),{...card('b','Ada',['seed']),reason:'fix resize'}];
  const {batches,runs}=await schedule(tasks,2);
  assert.deepEqual(batches[1],['a','b']);
  assert.equal(runs[2].owner,'Bob');
  assert.match(runs[2].reason,/fix resize/);
  for(const guard of [{fixedOwner:true},{writePaths:['a.js']},{taskRole:'qa'}]){
    const result=await schedule([...tasks.slice(0,2),{...tasks[2],...guard}],2);
    assert.equal(result.batches.length,3);
  }
});

test('wait for the in-flight dependency without restarting it',async()=>{
  const latch=Promise.withResolvers();
  const {runs,failure}=await schedule([card('ui'),card('api')],2,{
    block:t=>t.id==='ui' && t.attempts===1?'waiting for api':null,
    merge:async w=>{if(w.taskId==='api') await latch.promise;return [];},
    supervise:({team})=>{
      latch.resolve();
      assert.equal(team.find(t=>t.id==='api').status,'running');
      return {action:'wait',taskId:'api',reason:'need new api'};
    }});
  assert.equal(failure,null);
  assert.deepEqual(runs.map(t=>t.id),['ui','api','ui']);
  assert.deepEqual(runs.at(-1).dependsOn,['api']);
});

import { planRepair, teamOptions } from '../lib/agentic/workflow/company-routing.mjs';

test('narrow a repair without losing ownership of other files on the next failure',async()=>{
  const original=[{...card('core'),writePaths:['a.js','b.js']}];
  const ctx={state:{taskPlan:{tasks:original},brownfield:{}},run:{tasks:original},graph:{}};
  for(const file of ['a.js','b.js']){
    const cards=await planRepair(ctx,ctx.run.tasks,file+':17: error');
    const {runs}=await schedule(cards,1,{repair:true});
    assert.deepEqual(runs[0].writePaths,[file]);
    await teamOptions(ctx,cards,{}).onLayerProgress({cards,statuses:{}});
    assert.deepEqual(ctx.run.tasks[0].writePaths,original[0].writePaths);
  }
});

test('diagnosis cannot borrow another card path',async()=>{
  const ctx={state:{pendingRecovery:{action:'diagnose'},brownfield:{}},ac:new AbortController(),
    tracer:{log(){}},resolveSupervisor:()=>({chat:()=>({content:JSON.stringify({action:'repair',taskIds:['a'],
      reason:'evidence',assignments:[{taskId:'a',writePaths:['b.js']}]})})})};
  await assert.rejects(planRepair(ctx,[card('a'),card('b')],'unknown'),/写入范围/);
});

test('a wait edge must not form a cycle',async()=>{
  await assert.rejects(schedule([card('a'),card('b','Bob',['a'])],1,{
    block:()=> 'blocked',supervise:()=>({action:'wait',taskId:'b',reason:'dependency'})
  }),/有环/);
});

test('fail-fast does not change owners even with an experienced peer idle',async()=>{
  const {runs}=await schedule([card('seed','Bob'),card('a','Ada',['seed']),card('b','Ada',['seed'])],2,{failFast:true});
  assert.deepEqual(runs.map(t=>t.owner),['Bob','Ada','Ada']);
});

test('only approved specialists can take over an interruption',async()=>{
  const attempt=owner=>schedule([card('core')],1,{specialists:['Physics'],
    block:t=>t.attempts===1?'collision':null,supervise:()=>({action:'reassign',owner,reason:'collision'})});
  const {runs}=await attempt('Physics');
  assert.equal(runs[1].owner,'Physics');
  await assert.rejects(attempt('Outsider'),/团队外/);
});
