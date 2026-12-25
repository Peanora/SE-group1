import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

async function fixture(t, chat) {
  const root=await mkdtemp(path.join(os.tmpdir(),'tf-director-'));
  const repo=path.join(root,'repo');
  await mkdir(repo);
  const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',windowsHide:true}).trim();
  git('init','-q');
  await writeFile(path.join(repo,'sum.mjs'),'export const sum=(a,b)=>a-b;');
  await writeFile(path.join(repo,'package.json'),JSON.stringify({name:'math',scripts:{test:'node --test'}}));
  git('add','-A');
  git('-c','user.name=QA','-c','user.email=test@local.invalid','commit','-qm','baseline');
  const app=await createApp({dataDir:path.join(root,'data'),loadEnv:false,teamEnabled:false,desktopToken:'local-test',
    desktopWorkflowModels:()=>({resolve:()=>({model:'local-test',chat})})});
  t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true,maxRetries:4})});
  const p=await app.store.create({name:'sum',source:{content:'修复 sum.mjs 的 sum(a,b) 使其返回两数之和。'}});
  return extra=>app.workflowEngine.startBrownfieldRun(p.id,{targetRepoPath:repo,sourceCommit:git('rev-parse','HEAD'),
    modelSelection:{executor:'native',model:'local-test',targetId:'codex-local'},requirePrdApproval:false,awaitCompletion:true,...extra});
}

test('desktop default asks director after intake and rejects premature release',async t=>{
  const calls=[];
  const start=await fixture(t,async opts=>{
    calls.push(opts.purpose);
    if(opts.purpose!=='director_next') throw Error('unexpected call');
    return {content:JSON.stringify({action:'release',reason:'skip checks'})};
  });
  const r=await start({});
  assert.deepEqual(calls,['director_next']);
  assert.equal(r.status,'failed');
  assert.equal(r.nodeTraces.intake.status,'passed');
  assert.match(r.automaticDelivery.error,/主管/);
  assert.ok(!r.releaseReceipt?.overallPassed);
});

test('a human meeting gate cannot be declined by the supervisor',async t=>{
  const calls=[];
  const start=await fixture(t,async opts=>{calls.push(opts.purpose);throw Error('stop before meeting')});
  const r=await start({requirePrdApproval:true});
  assert.ok(calls.some(p=>p.startsWith('meeting_')));
  assert.notEqual(r.status,'completed');
});

test('a verified gap can recall QA without opening a writable task or relaxing release gates', async()=>{
  const { directRepair,pendingFrom }=await import('../lib/agentic/workflow/director.mjs');
  const bf={headCommitSha:'abc',diff:{changedFiles:['sum.mjs']}};
  const ctx={state:{brownfield:bf,review:{blockingVerificationGaps:[{evidence:{status:'verified'}}]}},
    graph:{},requirements:'do not mutate input',ac:new AbortController(),tracer:{log(){},registerArtifact(){}},
    guardedResolveLlm:()=>({chat:async()=>({content:JSON.stringify({action:'probe',preserveArguments:true,reason:'missing evidence'})})})};
  const plan={targetNodeId:'review'};
  await directRepair(ctx,'review',plan,Error('not covered'));
  assert.equal(plan.targetNodeId,'api_test');
  assert.equal(bf.independentTestRequired,true);
  assert.equal(ctx.state.verificationRequest.preserveArguments,true);
  const nodes=['release','coding','review','api_test','intake'].map(id=>({id,enabled:true}));
  assert.deepEqual([...pendingFrom(nodes,'api_test')],['api_test','review','release']);
});

test('static browser supplements require observable post-action assertions and reject external instructions', async()=>{
  const {parseScenario,browserProofMatches}=await import('../lib/agentic/workflow/browser-supplement.mjs');
  const click={type:'click',selector:'#card'};
  const expect={type:'assertText',text:'cat'};
  assert.throws(()=>parseScenario({actions:[click]}));
  assert.throws(()=>parseScenario({actions:[expect,click]}));
  assert.throws(()=>parseScenario({actions:[{type:'navigate',url:'https://example.invalid'},expect]}));
  assert.throws(()=>parseScenario({actions:[click,{...expect,text:' '}]}));
  const plan=parseScenario({actions:[click,expect]});
  assert.equal(browserProofMatches({browserRequest:{},browserPlan:plan,brownfield:{headCommitSha:'old'},
    browserProof:{commit:'other',ok:true}}),false);
});

test('supervisor can change course after seeing the plan, limit parallelism and keep validation mandatory',async()=>{
  const {nextAssignment,pendingFrom}=await import('../lib/agentic/workflow/director.mjs');
  const nodes=['intake','meeting','spec','planning','design_review','coding','api_test','review','release']
    .map(id=>({id,enabled:true,kind:'stage'}));
  const graph={nodes,maxReworkRounds:3,maxDevelopers:2};
  const answers=['meeting','spec','replan','design_review'];
  const ctx={state:{},graph,requirements:'two modules',ac:new AbortController(),reworkFeedbackByNode:{},
    run:{executionMode:'brownfield',workflowGraph:graph,dispatchPolicy:'supervisor-v1'},
    tracer:{log(){},registerArtifact(){}},
    guardedResolveLlm:()=>({chat:async({messages})=>{
      const facts=JSON.parse(messages.at(-1).content);
      const action=answers.shift();
      if (action==='replan') assert.equal(facts.tasks.length,1);
      if (action==='design_review') assert.equal(facts.tasks.length,2);
      return {content:JSON.stringify({action,reason:'separate owners',workers:10})};
    }})};
  const pending=pendingFrom(nodes);
  const actions=[];
  while(pending.size) {
    const node=await nextAssignment(ctx,pending);
    actions.push(node);
    if(node==='planning') ctx.state.taskPlan={tasks:ctx.state.directorReplanned?[{id:'A'},{id:'B'}]:[{id:'original'}]};
    pending.delete(node);
  }
  assert.deepEqual(actions,['intake','meeting','spec','planning','planning','design_review','coding','api_test','review','release']);
  assert.equal(ctx.state.directorWidth,2);
  assert.equal(ctx.state.directorLog[4].action,'replan');
  assert.ok(!ctx.state.directorLog[5].choices.includes('replan'));
});

test('unknown read-only failures are investigated once, permissions and uncertain writes fail closed',async()=>{
  const {investigateFailure,directRepair}=await import('../lib/agentic/workflow/director.mjs');
  const ctx={state:{},ac:new AbortController(),graph:{},requirements:'fix',
    tracer:{log(){},registerArtifact(){}},guardedResolveLlm:()=>({chat:async opts=>{
      assert.match(opts.messages.at(-1).content,/violet-finch/);
      return {content:JSON.stringify({action:'replan',reason:'isolate the failing adapter',instruction:'preserve the public API'})};
    }})};
  const problem=Error('violet-finch');
  const attempt=(id,err=problem)=>investigateFailure(ctx,id,err,{preCoding:0},{preCoding:2});
  assert.equal(attempt('planning',Error('access denied')),null);
  assert.equal(attempt('coding'),null);
  const plan=attempt('planning');
  await directRepair(ctx,'planning',plan,problem);
  assert.match(plan.instruction,/preserve the public API/);
  assert.equal(attempt('planning'),null);
});

test('review failures can demand real interaction checks instead of additional coding', async()=>{
  const { directRepair }=await import('../lib/agentic/workflow/director.mjs');
  const ctx={state:{brownfield:{headCommitSha:'abc',diff:{changedFiles:['index.html']}},
    review:{blockingVerificationGaps:[{evidence:{status:'verified'}}]}},
    graph:{},requirements:'flip',ac:new AbortController(),tracer:{log(){},registerArtifact(){}},
    guardedResolveLlm:()=>({chat:async()=>({content:JSON.stringify({action:'browser',reason:'check clicks'})})})};
  const plan={targetNodeId:'review'};
  await directRepair(ctx,'review',plan,Error('gap'));
  assert.equal(plan.targetNodeId,'api_test');
  assert.match(ctx.state.browserRequest.detail,/check clicks/);
  assert.equal(ctx.state.brownfield.independentTestRequired,undefined);
});

test('a default two-repair budget can use a second opinion before exhaustion', async()=>{
  const {diagnose}=await import('../lib/agentic/workflow/supervisor-diagnosis.mjs');
  const {directRepair}=await import('../lib/agentic/workflow/director.mjs');
  const calls=[];
  const ctx={state:{brownfield:{headCommitSha:'abc'}},ac:new AbortController(),requirements:'event',
    graph:{},tracer:{log(){},registerArtifact(){}},guardedResolveLlm:()=>({chat:async({messages})=>{
      const {choices,failure}=JSON.parse(messages.at(-1).content);
      assert.deepEqual(choices,['joint','hold']);
      assert.equal(failure.occurrence,2);
      return {content:JSON.stringify({action:'joint',reason:'same defect'})};
    }})};
  const plan={targetNodeId:'coding',maxRounds:2,occurrence:2};
  await directRepair(ctx,'review',plan,Error('unexpected event'));
  assert.ok(plan.joint && plan.diagnose);
  ctx.state.pendingRecovery=plan;
  const cards=[{id:'a',owner:'Lin',writePaths:['src/app.js']},{id:'b',owner:'Chen',writePaths:['src/ui.js']}];
  const result=await diagnose(ctx,cards,'unexpected event',async(_ctx,_prompt,input,peer)=>{
    calls.push(Boolean(peer));
    if (peer) return {action:'advise',reason:'check the event listener'};
    assert.match(input.independentAdvice,/event listener/);
    return {action:'repair',reason:'trace event',taskIds:['a'],assignments:[{taskId:'a',owner:'Chen'}]};
  });
  assert.deepEqual(calls,[true,false]);
  assert.equal(result.selected[0].owner,'Chen');
  assert.deepEqual(result.selected[0].writePaths,['src/app.js']);
});

test('director partitions a card by exact paths, preserving successor dependencies and ownership',async()=>{
  const {delegate}=await import('../lib/agentic/workflow/delegation.mjs');
  const a={id:'A',owner:'dev',writePaths:['app.cs','test.cs'],dependsOn:[]};
  const b={id:'B',owner:'dev',writePaths:['other.cs'],dependsOn:['A']};
  const part={taskId:'A',paths:['test.cs'],owner:'测试开发',goal:'验证控制器事件'};
  const cards=delegate([a,b],[part],['测试开发']);
  assert.equal(cards.length,3);
  const testCard=cards.find(c=>c.owner==='测试开发');
  assert.deepEqual(testCard.writePaths,['test.cs']);
  assert.deepEqual(cards.find(c=>c.id==='A').writePaths,['app.cs']);
  assert.ok(cards.find(c=>c.id==='B').dependsOn.includes(testCard.id));
  assert.deepEqual(a.writePaths,['app.cs','test.cs']);
  for(const invalid of [[part,part],[{...part,paths:['other.cs']}],[{...part,owner:'external'}]]) {
    assert.throws(()=>delegate([a,b],invalid,['测试开发']));
  }
  assert.throws(()=>delegate([{...a,fixedOwner:true}],[part],['测试开发']));
});

test('a single-owner repair can enlist a declared specialist with a new hypothesis and original scope',async()=>{
  const {diagnose}=await import('../lib/agentic/workflow/supervisor-diagnosis.mjs');
  const state={brownfield:{headCommitSha:'abc'},directorSpecialists:['输入事件工程师'],pendingRecovery:{joint:true}};
  const answer={action:'repair',reason:'追踪事件',taskIds:['a'],assignments:[{taskId:'a',owner:'输入事件工程师'}]};
  const cards=[{id:'a',owner:'dev',writePaths:['game.cs']}];
  const result=await diagnose({state},cards,'failed',async(_c,_s,input,peer)=>{
    if(peer) return {action:'advise',reason:'compare callback phase'};
    assert.deepEqual(input.specialists,state.directorSpecialists);
    return answer;
  });
  assert.equal(result.selected[0].owner,'输入事件工程师');
  assert.deepEqual(result.selected[0].writePaths,['game.cs']);
  assert.match(result.reason,/compare callback phase/);
});

test('verified browser gap cannot be answered by repeating an unchanged review',async()=>{
  const {directRepair}=await import('../lib/agentic/workflow/director.mjs');
  const ctx={state:{brownfield:{headCommitSha:'abc',diff:{changedFiles:['index.html']}},
    review:{blockingVerificationGaps:[{evidence:{status:'verified'}}]}},
    graph:{},requirements:'flip',ac:new AbortController(),tracer:{log(){},registerArtifact(){}},
    guardedResolveLlm:()=>({chat:async({messages})=>{
      const {choices}=JSON.parse(messages[1].content);
      assert.deepEqual(choices,['browser','hold']);
      return {content:JSON.stringify({action:'browser',reason:'observe'})};
    }})};
  const plan={targetNodeId:'review'};
  await directRepair(ctx,'review',plan,Error('gap'));
  assert.equal(plan.targetNodeId,'api_test');
});

const directTask={title:'Sum',owner:'Developer',description:'Fix addition',acceptance:['sum(1,2) equals 3'],writePaths:['sum.mjs']};

async function directRun(t,writePaths) {
  let coding;
  const calls=[];
  const start=await fixture(t,async ({purpose,messages})=>{
    if (purpose==='brownfield_turn_1') coding=messages.map(m=>m.content).join('\n');
    calls.push(purpose);
    if (purpose!=='director_next') throw Error('stop at '+purpose);
    return {content:JSON.stringify({action:'planning',reason:'single module',instruction:'Keep API stable',directTask:{...directTask,writePaths},skipDesignReview:true})};
  });
  return {run:await start({}),calls,coding};
}

test('direct planning records evidence and authorized omission before coding',async t=>{
  const {authorizedOmission}=await import('../lib/agentic/workflow/evidence-policy.mjs');
  const {run,calls,coding}=await directRun(t,directTask.writePaths);
  assert.deepEqual(calls,['director_next','brownfield_turn_1']);
  const planning=run.nodeTraces.planning;
  assert.equal(planning.evidence.status,'passed');
  for (const name of ['architecture.md','tasks.md','schedule-plan.md'])
    assert.ok(planning.artifacts.some(file=>file.name===name));
  assert.equal(run.nodeTraces.planning.status,'passed');
  assert.equal(authorizedOmission(run,'design_review'),true);
  assert.equal(run.tasks[0].id,'TASK-001');
  assert.match(coding,/Keep API stable[\s\S]*Fix addition/u);

  assert.equal(run.nodeTraces.coding.status,'failed');
});

test('invalid direct scope falls back to PM',async t=>{
  const {validateDirectTask}=await import('../lib/agentic/workflow/director.mjs');
  const minimal={title:'Sum',writePaths:['sum.mjs']};
  assert.deepEqual(validateDirectTask(minimal,true,{instruction:'Fix sum'}),{
    ...minimal,owner:'开发负责人',description:'Fix sum',acceptance:['Fix sum'],skipDesignReview:true});
  assert.equal(validateDirectTask({...minimal,writePaths:['.env']},true,{reason:'Fix sum'}),null);
  for (const writePaths of [['../outside'],['.git/config'],['.env'],['/abs'],['a','./a'],['a','b','c','d','e']])
    assert.equal(validateDirectTask({...directTask,writePaths},true),null);
  const {calls}=await directRun(t,['../outside']);
  assert.equal(calls[1],'pm_task_plan');
});

test('only small low risk supervisor diffs use one review seat',async()=>{
  const {shouldUseParallelReviewSeats:parallel}=await import('../lib/agentic/workflow/brownfield-nodes.mjs');
  const run={dispatchPolicy:'supervisor-v1'};
  const diff={changedFiles:['main.js'],patch:'--- a\n+++ b\n'+ '+x\n-y\n'.repeat(60)};
  assert.equal(parallel({run,diff}),false);
  assert.equal(parallel({diff}),true);
  assert.equal(parallel({graph:{workflowPreset:'single_dev_mvp'}}),false);
  for (const changedFiles of [[],['a','b','c'],['security.js'],['lib/auth.js'],['view.tsx'],['package.json']])
    assert.equal(parallel({run,diff:{...diff,changedFiles}}),true);
  for (const state of [{team:{tasks:[1,2]}},{taskPlan:{tasks:[1,2]}},{unityBootstrap:{}},{mcpVerification:{}},{review:{blockingCodeDefects:[1]}}])
    assert.equal(parallel({run,diff,state}),true);
  assert.equal(parallel({run,diff:{...diff,patch:diff.patch+'+x'}}),true);
  assert.equal(parallel({run,diff:{...diff,insertions:120,deletions:1}}),true);
});

test('single-seat reported gaps enable a probe but unverified gaps do not', async () => {
  const { directRepair } = await import('../lib/agentic/workflow/director.mjs');
  for (const evidenceStatus of ['reported', 'unverified']) {
    const state = { brownfield: { headCommitSha: 'abc', diff: { changedFiles: ['sum.mjs'] } },
      review: { blockingVerificationGaps: [{ evidenceStatus }] } };
    const ctx = { state, graph: {}, requirements: 'sum', ac: new AbortController(), tracer: { log() {}, registerArtifact() {} },
      guardedResolveLlm: () => ({ chat: async () => ({ content: JSON.stringify({ action: 'probe', reason: 'missing evidence' }) }) }) };
    const plan = { targetNodeId: 'review' };
    await directRepair(ctx, 'review', plan, Error('not covered'));
    assert.equal(plan.targetNodeId, evidenceStatus === 'reported' ? 'api_test' : 'review');
    assert.equal(Boolean(plan.probe), evidenceStatus === 'reported');
  }
});
test('director preserves width through spec and design review until explicit coding',async()=>{
  const {nextAssignment}=await import('../lib/agentic/workflow/director.mjs');
  const nodes=['spec','planning','design_review','coding'].map(id=>({id,enabled:true,kind:'stage'}));
  const graph={nodes,maxDevelopers:3};
  let action='spec';
  const ctx={state:{directorWidth:3},graph,requirements:'modules',ac:new AbortController(),
    run:{executionMode:'brownfield',workflowGraph:graph,dispatchPolicy:'supervisor-v1'},
    engine:{emitSse(){}},tracer:{finishNode(){},log(){},registerArtifact(){}},
    guardedResolveLlm:()=>({chat:async()=>({content:JSON.stringify({action,reason:'test',workers:1})})})};
  assert.equal(await nextAssignment(ctx,new Set(['spec','planning'])),'spec');
  assert.equal(ctx.state.directorWidth,3);
  action='design_review';
  assert.equal(await nextAssignment(ctx,new Set(['design_review','coding'])),'design_review');
  assert.equal(ctx.state.directorWidth,3);
  assert.equal(await nextAssignment(ctx,new Set(['coding'])),'coding');
  assert.equal(ctx.state.directorWidth,3);
  action='coding';
  assert.equal(await nextAssignment(ctx,new Set(['design_review','coding'])),'coding');
  assert.equal(ctx.state.directorWidth,1);
});

test('director offers stack-specific verification and one conflict audit',async()=>{
  const {directRepair}=await import('../lib/agentic/workflow/director.mjs');
  for (const [file,first] of [['sum.mjs','probe'],['a.py','supplement'],['a.cs','supplement'],['src/app.mjs','supplement']]) {
    const state={brownfield:{headCommitSha:'abc',diff:{changedFiles:[file]}},
      review:{blockingVerificationGaps:[{evidenceStatus:'reported'}]}};
    let choices;
    let action=first;
    const ctx={state,graph:{},requirements:'fix',ac:new AbortController(),tracer:{log(){},registerArtifact(){}},
      guardedResolveLlm:()=>({chat:async({messages})=>{
        choices=JSON.parse(messages[1].content).choices;
        return {content:JSON.stringify({action,reason:'check'})};
      }})};
    await directRepair(ctx,'review',{targetNodeId:'review'},Error('gap'));
    assert.equal(choices[0],first);
    if (first==='probe') assert.deepEqual(choices,['probe','hold']);
    state.behaviorPlan={cases:[{}]};
    action='repair';
    await directRepair(ctx,'review',{targetNodeId:'coding'},Error('math'));
    assert.ok(!choices.includes('audit_qa'));
    state.reworkHistory=[{failedNodeId:'review'}];
    state.brownfield.independentTest={ok:false};
    action='audit_qa';
    await directRepair(ctx,'api_test',{targetNodeId:'coding'},Error('math'));
    assert.ok(choices.includes('audit_qa'));
    state.reworkHistory=[{failedNodeId:'api_test'}];
    action='audit_qa';
    await directRepair(ctx,'review',{targetNodeId:'coding'},Error('math'));
    assert.ok(state.behaviorAuditRequest);
    state.behaviorPlanAudited=true;
    action='repair';
    await directRepair(ctx,'review',{targetNodeId:'coding'},Error('math'));
    assert.deepEqual(choices,['diagnose','repair','joint','hold']);
  }
});

test('full-stack reviewer can request both verifiers through either action',async()=>{
  const {directRepair}=await import('../lib/agentic/workflow/director.mjs');
  for(const action of ['browser','supplement']){
    const changedFiles=['src/app.mjs','src/db.mjs','public/index.html'];
    const state={brownfield:{headCommitSha:'abc',diff:{changedFiles}},
      review:{blockingVerificationGaps:[{evidence:{status:'verified'}}]}};
    const ctx={state,graph:{},requirements:'save',ac:new AbortController(),tracer:{log(){},registerArtifact(){}},
      guardedResolveLlm:()=>({chat:async({messages})=>{
        assert.deepEqual(JSON.parse(messages[1].content).choices,['supplement','browser','hold']);
        return {content:JSON.stringify({action,reason:'verify'})};
      }})};
    const plan={targetNodeId:'review'};
    await directRepair(ctx,'review',plan,Error('gap'));
    assert.equal(plan.targetNodeId,'api_test');
    assert.ok(state.supplementRequest && state.browserRequest);
    state.brownfield.supplementTest={ok:true};
    delete state.browserRequest;
    ctx.guardedResolveLlm=()=>({chat:async({messages})=>{
      assert.deepEqual(JSON.parse(messages[1].content).choices,['browser','hold']);
      return {content:JSON.stringify({action:'browser',reason:'observe'})};
    }});
    await directRepair(ctx,'review',{targetNodeId:'review'},Error('remaining gap'));
    assert.ok(state.browserRequest);
  }
});

function fastContext(brownfield) {
  const state = { brownfield, team: { tasks: [{ writePaths: ['Source/Game/A.cpp'] }, { writePaths: ['Tests/B.cpp'] }] } };
  const ctx = { state, run: { dispatchPolicy: 'supervisor-v1' }, graph: {}, requirements: 'fix',
    ac: new AbortController(), tracer: { log() {}, registerArtifact() {} }, calls: 0,
    guardedResolveLlm: () => ({ chat: async ({ messages }) => {
      ctx.calls++;
      const choices = JSON.parse(messages[1].content).choices;
      const action = ['release', 'repair', 'joint'].find(x => choices.includes(x));
      return { content: JSON.stringify({ action, reason: 'checked' }) };
    } }) };
  return ctx;
}

test('first api failure routes proof and owned compiler errors without asking', async () => {
  const { directRepair } = await import('../lib/agentic/workflow/director.mjs');
  const ctx = fastContext({ runtimeProof: { status: 'failed', blockers: ['missing EXP-01'] } });
  const plan = { occurrence: 1, targetNodeId: 'coding' };
  await directRepair(ctx, 'api_test', plan, Error('proof'));
  assert.match(plan.instruction, /missing EXP-01/u);
  assert.equal(ctx.state.directorWidth, 1);
  ctx.state.brownfield = { testResult: { stderr: 'D:\\repo\\Source\\Game\\A.cpp(123): error C2011\nTests/B.cpp(45): error C2001' } };
  await directRepair(ctx, 'api_test', plan, Error('build'));
  assert.equal(ctx.calls, 0);
  assert.equal(ctx.state.directorWidth, 2);
  assert.deepEqual(ctx.state.directorLog.map(x => x.action), ['repair', 'repair']);
});

test('later, interactive and unowned failures still consult supervisor', async () => {
  const { directRepair } = await import('../lib/agentic/workflow/director.mjs');
  for (const [occurrence, file, interactive] of [[2, 'Tests/B.cpp'], [1, 'Other.cpp'], [1, 'Tests/B.cpp', true]]) {
    const ctx = fastContext({ testResult: { stderr: file + '(45): error C2001' } });
    ctx.run.interactiveSupervisorHold = interactive;
    await directRepair(ctx, 'api_test', { occurrence, targetNodeId: 'coding' }, Error('build'));
    assert.equal(ctx.calls, 1);
  }
});

test('advisory alone releases while explicit follow-up invokes goal checkpoint', async () => {
  const { goalCheckpoint } = await import('../lib/agentic/workflow/director.mjs');
  const ctx = fastContext({ headCommitSha: 'abc' });
  ctx.state.review = { verdict: 'pass', candidateCommit: 'abc', issues: [{ severity: 'advisory' }] };
  assert.equal(await goalCheckpoint(ctx), 'release');
  assert.equal(ctx.calls, 0);
  ctx.state.followUpWaves = [{ id: 'W1', trigger: 'repair', status: 'completed' }];
  assert.equal(await goalCheckpoint(ctx), 'release');
  assert.equal(ctx.calls, 0);
  ctx.state.review.followUpRisks = ['check'];
  await goalCheckpoint(ctx);
  assert.equal(ctx.calls, 1);
});
