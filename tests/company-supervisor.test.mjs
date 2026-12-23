import { operateTeam } from '../lib/agentic/workflow/company-supervisor.mjs';
import { planRepair } from '../lib/agentic/workflow/company-routing.mjs';
import { runStageSchedule } from '../lib/agentic/workflow/stage-coordinator.mjs';
import { stageAdapters, stageFixture } from './helpers/stage-fixture.mjs';
import { resolveWorktreeAllocation } from '../lib/runtime/git-worktree.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { runLayeredBrownfieldCoding } from '../lib/agentic/parallel-coder.mjs';

const card = (id, owner, dependsOn = []) => ({id, owner, title:id, writePaths:[id+'.mjs'], dependsOn});
async function setup(t, tasks, work) {
  const root=await mkdtemp(path.join(os.tmpdir(),'company-'));
  t.after(()=>rm(root,{force:true,recursive:true,maxRetries:4}));
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  git('init','-q');
  await writeFile(path.join(root,'test.mjs'),tasks.map(task=>"import './"+task.id+".mjs';").join('\n'));
  await writeFile(path.join(root,'.gitignore'),'trees/\n');
  git('add','.');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base');
  return {tasks,repoPath:root,runId:'company',worktreesRoot:path.join(root,'trees'),verifyCommand:'node test.mjs',
    llmForRole:()=>({nativeAgent:true,chat:async ({nativeTask})=>{
      const reply=await work(nativeTask);
      return reply || {content:'ok',changes:[{path:nativeTask.writePaths[0],content:'export const ok=true;'}]};
    }})};
}

test('a released seat starts dependent work while an unrelated worker is still busy',async t=>{
  const order=[];
  const gate=Promise.withResolvers();
  const options=await setup(t,[card('a','sim'),card('b','ui'),card('c','sim',['a'])],async task=>{
    order.push(task.taskId);
    if(task.taskId==='b') {
      // Only c should release b. The timeout detects a deadlock, never simulates completion.
      const timer=setTimeout(()=>gate.reject(Error('dependent job did not start')),45000);
      try { await gate.promise; } finally { clearTimeout(timer); }
    }
    if(task.taskId==='c') gate.resolve();
    order.push(task.taskId+'-done');
  });

  const result=await runLayeredBrownfieldCoding({...options,maxWorkers:2});
  assert.equal(result.ok,true,result.summary);
  assert.ok(order.includes('c') && order.indexOf('c')<order.indexOf('b-done'),order.join());
});

test('supervisor can split a failed task without losing successful siblings or downstream gates',async t=>{
  const tasks=[card('a','dev'),card('b','ui'),card('c','qa',['a'])];
  tasks[0].writePaths.push('helper.mjs');
  const order=[];
  const opts=await setup(t,tasks,async task=>{
    order.push(task.taskId);
    if(task.taskId==='a' && order.filter(id=>id==='a').length===1) throw Error('module too large');
  });
  const result=await runLayeredBrownfieldCoding({...opts,supervise:async()=>({action:'split',path:'helper.mjs',owner:'ui',title:'helper'})});
  assert.equal(result.ok,true,result.summary);
  assert.equal(order.filter(id=>id==='b').length,1);
  assert.ok(order.indexOf('a.part1')>0 && order.indexOf('a.part1')<order.lastIndexOf('a'));
  assert.ok(order.lastIndexOf('a')<order.indexOf('c'));
});

test('pre-integration split persists even if no task has completed before pause',async t=>{
  const tasks=[card('a','dev')];
  tasks[0].writePaths.push('helper.mjs');
  let snapshot;
  let calls=0;
  const options=await setup(t,tasks,async ()=>{ if (++calls===1) throw Error('split needed'); });
  await assert.rejects(runLayeredBrownfieldCoding({...options,
    onLayerProgress:p=>{snapshot=p;},pausing:()=>snapshot?.cards.length===2,pause:()=>{throw Error('paused');},
    supervise:()=>({action:'split',path:'helper.mjs',owner:'dev'}),
  }),/paused/u);
  assert.deepEqual(snapshot.completedTaskIds,[]);
  const result=await runLayeredBrownfieldCoding({...options,resumeProgress:snapshot});
  assert.equal(result.ok,true,result.summary);
  assert.equal(calls,3);
  assert.deepEqual(result.parallelSummary.workers.at(-1).filesModified,['a.mjs']);
});

test('repair selects only responsible cards, ambiguous failures need a supervisor and unknown IDs are refused',async()=>{
  const tasks=[card('a','Ada'),card('b','Bob',['a'])];
  const ctx={state:{brownfield:{headCommitSha:'abc'}},ac:new AbortController(),tracer:{log(){}}};
  const repair=await planRepair(ctx,tasks,'b.mjs:23 TypeError');
  assert.deepEqual(repair.map(t=>t.id),['b']);
  assert.deepEqual(repair[0].dependsOn,[]);
  assert.deepEqual(tasks[1].dependsOn,['a']);
  ctx.resolveSupervisor=()=>({chat:async()=>({content:JSON.stringify({action:'repair',taskIds:['external']})})});
  await assert.rejects(planRepair(ctx,tasks,'timeout'),/未知/u);
});

function stoppedTeam(overrides) {
  const state={workers:[],receipts:[],fallbackIds:[],completedTaskIds:new Set()};
  return operateTeam({tasks:[{...card('a','Ada'),writePaths:['a','b']}],state,width:1,
    select:tasks=>tasks,dispatch(){},save(){},summary:w=>w,cleanup(){},
    run:async()=>({status:'failed',receipts:[],error:'too large'}),...overrides});
}

test('no escalation on first error, unknown native completion or cancellation',async()=>{
  const supervise=()=>assert.fail('unexpected supervisor call');
  await assert.rejects(stoppedTeam({supervise,failFast:true}),/已停止/u);
  await assert.rejects(stoppedTeam({supervise,run:async()=>({uncertain:true,status:'failed',receipts:[]})}),/未确认/u);
  await assert.rejects(stoppedTeam({supervise,signal:AbortSignal.abort()}),{name:'AbortError'});
  await assert.rejects(stoppedTeam({supervise:()=>({action:'split',path:'outside'})}),/原卡/u);
  await assert.rejects(stoppedTeam({supervise:()=>({action:'reassign',owner:'external'})}),/团队外/u);
});

test('stage supervisor lends an idle developer but respects explicit task owners',async()=>{
  for(const pinned of [false,true]){
    const cfg=stageFixture(), io=stageAdapters();
    const row={...cfg.plan.tasks[1],id:'T-extra',title:'extra',sharedEntities:[],writePaths:['src/extra.mjs']};
    const develop = io.develop;
    io.develop = async job=>{
      if(job.stage.index===1) await new Promise(resolve=>setTimeout(resolve,40));
      return develop(job);
    };
    cfg.plan.tasks.push(row);
    cfg.policy.activeSupervision=true;
    if(pinned) cfg.policy.stages=[{}, {tasks:[{title:'extra',owner:'Ada'},{title:'feature 1',owner:'Ada'}]}];
    const {state}=await runStageSchedule({...cfg,io});
    const events=state.events.filter(e=>e.type==='supervisor_reassign');
    assert.equal(events.length,pinned?0:1);
    assert.ok(state.stages.every(stage=>stage.status==='passed'));
  }
});

test('supervision does not hold a free development seat or replay integrated work',async()=>{
  const state={workers:[],receipts:[],fallbackIds:[],completedTaskIds:new Set()};
  const started=[], released=Promise.withResolvers();
  const timer=setTimeout(()=>released.reject(Error('blocked development seat')),3000);
  try {
    const result=await operateTeam({state,width:1,tasks:[card('a','Ada'),card('b','Bob')],
      select:tasks=>tasks.slice(0,1),conflict:()=>false,dispatch(){},save(){},cleanup(){},
      summary:worker=>worker,merge:async()=>[],head:async()=>'candidate',
      run:async task=>{
        started.push(task.owner);
        if(task.id==='b') released.resolve();
        return {receipts:[],status:started.length===1?'failed':'passed'};
      },
      supervise:async()=>{await released.promise;return {action:'reassign',owner:'Bob',reason:'handoff'};},
    });
    assert.equal(result,null);
    assert.deepEqual(started,['Ada','Bob','Bob']);
  } finally { clearTimeout(timer); }
});

test('repair excludes echoed command paths and uses NUnit source frames',async()=>{
  const tasks=[{...card('runner','A'),writePaths:['scripts/run-unity-tests.mjs']},
    {...card('archive','B'),writePaths:['Assets/ExerciseArchive.cs']},
    {...card('view','C'),writePaths:['Assets/ExerciseScenarioTests.cs']}];
  const ctx={state:{brownfield:{headCommitSha:'abc'}},resolveSupervisor(){throw Error('diagnosis required');}};
  const message='目标仓库测试未通过（command=node scripts/run-unity-tests.mjs，exitCode=1）\nFAIL Test';
  const frames='\n at X in D:/cache/Assets/ExerciseArchive.cs:53\n at Y (at Assets/ExerciseScenarioTests.cs:61)';
  assert.deepEqual((await planRepair(ctx,tasks,message+frames)).map(t=>t.id),['archive','view']);
  await assert.rejects(planRepair(ctx,tasks,message),/diagnosis required/u);
  assert.equal((await planRepair(ctx,tasks,'scripts/run-unity-tests.mjs:20'))[0].id,'runner');
});

test('Windows Unity worktree reserves room for package imports even below the Git limit',()=>{
  const worktreesRoot=path.resolve('work','U'.repeat(43));
  const opts={worktreesRoot,runId:'31389061-3588-4f32-bcff-446cf2d65be5-integrated',platform:'win32',tmpDir:path.parse(worktreesRoot).root};
  const unity=resolveWorktreeAllocation({...opts,unity:true});
  const file='Library/PackageCache/com.unity.render-pipelines.core@285af6b8c83f/Editor-PrivateShared/Tools/Converter/Window/RenderPipelineConverterVisualElementListFilter.uxml.meta';
  assert.ok(path.join(unity.worktreePath,file).length<260);
  assert.equal(unity.branchName,resolveWorktreeAllocation(opts).branchName);
});

test('Unity runner summary without frames maps each failing method to its card at the tested commit',async t=>{
  const tasks=['runner','archive','scene'].map(id=>card(id,id));
  tasks[0].writePaths=['scripts/run-unity-tests.mjs'];
  tasks[1].writePaths=['ExportTests.cs'];
  tasks[2].writePaths=['SceneTests.cs'];
  const {repoPath}=await setup(t,tasks,async()=>{});
  const git=(...args)=>execFileSync('git',args,{cwd:repoPath,encoding:'utf8'}).trim();
  await writeFile(path.join(repoPath,'ExportTests.cs'),'[Test] public void SaveRun() {}');
  await writeFile(path.join(repoPath,'SceneTests.cs'),'[UnityTest] public IEnumerator StableWindow() {}');
  git('add','.');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','tests');
  const headCommitSha=git('rev-parse','HEAD');
  await writeFile(path.join(repoPath,'SceneTests.cs'),'changed locally');
  const ctx={state:{brownfield:{worktreePath:repoPath,headCommitSha}},resolveSupervisor(){throw Error('diagnosis required');}};
  const feedback='command=node scripts/run-unity-tests.mjs，exitCode=1\n  - FAIL SaveRun: null\n  - FAIL StableWindow: false';
  assert.deepEqual((await planRepair(ctx,tasks,feedback)).map(t=>t.id),['archive','scene']);
  await assert.rejects(planRepair(ctx,tasks,feedback+'\n - FAIL Unknown: failed'),/diagnosis required/u);
});

test('a director split reaches separate worktrees and the successor waits for both commits',async t=>{
  const {nextAssignment}=await import('../lib/agentic/workflow/director.mjs');
  const {teamOptions}=await import('../lib/agentic/workflow/company-routing.mjs');
  const tasks=[card('a','dev'),card('b','dev',['a'])];
  tasks[0].writePaths.push('helper.mjs');
  const graph={nodes:[{id:'design_review',kind:'stage',enabled:true},{id:'coding',kind:'stage',enabled:true}],maxDevelopers:2};
  const ctx={state:{taskPlan:{tasks}},run:{dispatchPolicy:'supervisor-v1',workflowGraph:graph,executionMode:'brownfield'},
    graph,ac:new AbortController(),requirements:'two files',engine:{emitSse(){}},tracer:{log(){},finishNode(){},registerArtifact(){}},
    guardedResolveLlm:()=>({chat:async()=>({content:JSON.stringify({action:'coding',reason:'independent',workers:2,
      specialists:['helper'],delegate:[{taskId:'a',paths:['helper.mjs'],owner:'helper',goal:'second file'}]})})})};
  await nextAssignment(ctx,new Set(['design_review','coding']));
  const seen=[];
  const options=await setup(t,tasks,async task=>{seen.push([task.taskId,task.writePaths]);});
  const result=await runLayeredBrownfieldCoding({...options,...teamOptions(ctx,ctx.state.directorCards,null)});
  assert.equal(result.ok,true,result.summary);
  assert.deepEqual(seen.at(-1),['b',['b.mjs']]);
  assert.deepEqual(Object.fromEntries(seen),{a:['a.mjs'],'a-D1':['helper.mjs'],b:['b.mjs']});
  assert.equal(ctx.state.team.tasks.find(c=>c.id==='a-D1').owner,'helper');
  assert.ok(ctx.state.topologyHistory.some(d=>d.active.length===2));
});

test('repair evidence narrows the actual worker worktree contract and preserves the checkpoint scope',async t=>{
  const original=[{...card('core','Ada'),writePaths:['unrelated.mjs','core.mjs']}];
  const tasks=await planRepair({state:{brownfield:{}}},original,'core.mjs:5: error');
  const seen=[];
  const options=await setup(t,tasks,async task=>{seen.push(task.writePaths);});
  let saved;
  const result=await runLayeredBrownfieldCoding({...options,onLayerProgress:p=>{saved=p;}});
  assert.equal(result.ok,true,result.summary);
  assert.deepEqual(seen,[['core.mjs']]);
  assert.deepEqual(saved.cards[0].writePaths,original[0].writePaths);
});

test('native zero diff retries only passive replies', async () => {
  const { runNativeBrownfield, shouldSkipZeroDiffRetry } = await import('../lib/agentic/brownfield.mjs');
  for (const reply of [{ toolCommandsCount: 2 }, { commands: ['ls', 'pwd'] }, { receipt: { commands: 2 } },
    { content: 'outside allowed write scope' }, { content: '目标不在本次写入范围' }]) {
    assert.equal(shouldSkipZeroDiffRetry(reply), true);
  }
  for (const commands of [1, 2]) {
    let calls = 0;
    const events = [];
    const llm = { chat: async () => {
      calls++;
      return { changes: [], content: '请确认', receipt: { commands } };
    } };
    const tracer = { log: (_node, _level, event) => events.push(event), recordPrompt() {}, registerArtifact() {} };
    await assert.rejects(runNativeBrownfield({ llm, messages: [{}, { content: 'fix' }], receipts: [], toolState: {}, tracer }),
      commands === 1 ? /未产生可导入/u : /转交主管重新调度/u);
    assert.equal(calls, commands === 1 ? 2 : 1);
    assert.ok(events.includes(commands === 1 ? 'native_zero_diff_retry' : 'native_zero_diff_skip_retry'));
  }
});
