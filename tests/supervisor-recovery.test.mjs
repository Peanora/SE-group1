import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { designEvidenceKey, recoveryDecision, continuous, failureKey, infrastructureAction, testOutput } from '../lib/agentic/workflow/supervisor-recovery.mjs';
import { planRepair } from '../lib/agentic/workflow/company-routing.mjs';
import { operateTeam } from '../lib/agentic/workflow/company-supervisor.mjs';
import { supportsUnitySession } from '../lib/runtime/unity-candidate.mjs';
import { unityReviewRisks, unityDiagnostics } from '../lib/agentic/workflow/unity-diagnostics.mjs';
import { normalizeWorkflowGraphDraft } from '../lib/agentic/workflow-validator.mjs';

async function temp(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(),'tf-sup-'));
  t.after(()=>rm(dir,{force:true,recursive:true,maxRetries:3}));
  return dir;
}
const card = (id,owner,files) => ({id,owner,writePaths:files,dependsOn:[]});
const tasks = [card('core','A',['Core.cs']),card('panel','B',['Tests.cs']),card('runner','C',['scripts/run-unity-tests.mjs'])];

test('skipped Unity tests require source diagnosis even when shutdown emitted transient noise',()=>{
  const result = {ok:false,stdout:'[unity-tests] PlayMode total=9 passed=8 failed=0 skipped=1',
    stderr:'abort_threads: Failed aborting id: 123'};
  const state = {brownfield:{headCommitSha:'a',testResult:result}};
  const row = recoveryDecision({state},'api_test',Error('failed'),{targetNodeId:'coding',maxRounds:3});
  assert.equal(row.action,'diagnose');
  assert.equal(row.target,'coding');
  result.stderr += '\nlicense denied';
  assert.equal(infrastructureAction(state,'failed'),'hold');
});

test('per-fault budget counts interleaved regressions and ignores changing measurements',()=>{
  const state = {brownfield:{headCommitSha:'sha'},recoveryLog:[]};
  function step(stdout) {
    state.brownfield.testResult = {stdout};
    const row = recoveryDecision({state},'api_test',Error('failed'),{targetNodeId:'coding',maxRounds:2});
    state.recoveryLog.push(row);
    return row.action;
  }
  assert.equal(step('- FAIL Lift(0.05f): 1.04'),'repair');
  assert.equal(step('- FAIL Read: null'),'repair');
  assert.equal(step('- FAIL Lift(0.05f): 1.07'),'diagnose');
  assert.equal(step('- FAIL Compare: Expected: True But was: False'),'diagnose');
  assert.equal(step('- FAIL Lift(0.05f): 2.12'),'hold');
  assert.notEqual(failureKey(state,'api_test','x'),failureKey(state,'review','x'));
});

test('transient runner failure gets a same-version verification and not a developer',()=>{
  const state = {brownfield:{testResult:{stderr:'Error: spawn EBUSY'}}};
  const plan = {targetNodeId:'coding',maxRounds:3};
  const one = recoveryDecision({state},'api_test',Error('failed'),plan);
  assert.equal(one.action,'recheck');
  assert.equal(one.target,'api_test');
  state.recoveryLog = [one];
  state.brownfield.testResult.stderr = 'Error: ETIMEDOUT child pid 4901';
  assert.equal(recoveryDecision({state},'api_test',Error('failed'),plan).action,'hold');
  state.brownfield.testResult.stdout = 'Assets/Core.cs(2,4): error CS0117';
  assert.equal(infrastructureAction(state,''),null);
  state.brownfield.testResult = {actualExecuted:false};
  assert.equal(infrastructureAction(state,''),'hold');
});

test('different review seats and independent failures retain their own repair counters',()=>{
  const state = {brownfield:{testResult:{ok:true},independentTest:{cases:[{id:'A',passed:false}]}},
    review:{blockingCodeDefects:[{title:'drift',target:'load'}]}};
  const review = failureKey(state,'review','blocked');
  state.review.blockingCodeDefects[0].title='contact';
  assert.notEqual(failureKey(state,'review','blocked'),review);
  const api = failureKey(state,'api_test','failed');
  state.brownfield.independentTest.cases[0].id='B';
  assert.notEqual(failureKey(state,'api_test','failed'),api);
  state.mcpVerification={ok:false,results:[{tool:'script.recompile_status',ok:false,payload:{errors:['Assets/Core.cs: error CS0117']}}]};
  assert.equal(infrastructureAction(state,'编译失败'),null);
  assert.equal(infrastructureAction(state,'权限不足'),'hold');
});

test('workflow option survives normalization, old versions, fail-fast and explicit budgets stay bounded',()=>{
  const graph = normalizeWorkflowGraphDraft({executionMode:'brownfield',continuousRework:true,maxReworkRounds:3},'demo');
  assert.ok(continuous({graph,run:{}}));
  for (const run of [{maxAutoReworkRounds:2},{enableAutoRework:false}]) assert.ok(!continuous({graph,run}));
  for (const patch of [{maxReworkRounds:1},{continuousRework:undefined},{failFast:true}]) {
    assert.ok(!continuous({graph:{...graph,...patch},run:{}}));
  }
});

test('NUnit evidence is scoped to invocation, timestamp and failed cases only',async t=>{
  const root = await temp(t);
  const dir = path.join(root,'demo-12345678','Logs','taskflow-verify');
  await mkdir(dir,{recursive:true});
  const at = Date.now();
  const xml = '<test-case result="Passed" fullname="OK"></test-case><test-case result="Failed" fullname="Lift(1)"><failure><message><![CDATA[Expected: True]]></message><stack-trace><![CDATA[at X in D:/foo/Assets/Core.cs:91]]></stack-trace></failure></test-case>';
  await writeFile(path.join(dir,'playmode-results-'+at+'-310.xml'),xml);
  assert.equal(await unityDiagnostics(311,at,root),'');
  assert.equal(await unityDiagnostics(310,at+1,root),'');
  assert.match(await unityDiagnostics(310,at,root),/^Lift\(1\)\nExpected: True\nAssets\/Core.cs:91$/u);
});

test('supervisor inspects frozen sources, dispatches across cards, cannot widen scope',async t=>{
  const root = await temp(t);
  const git = (...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  git('init','-q');
  await writeFile(path.join(root,'Core.cs'),'class Core { int Speed = 8; }');
  await writeFile(path.join(root,'Tests.cs'),'void Trial() { Assert.IsTrue(false); }');
  git('add','.');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','frozen');
  await writeFile(path.join(root,'Core.cs'),'uncommitted');
  const recovery = {action:'diagnose',key:'K'};
  const requests = [];
  const responses = [{action:'inspect',paths:['Core.cs']},{action:'repair',taskIds:['core','panel'],
    reason:'漂移',assignments:[{taskId:'core',owner:'C',instruction:'复测绝对距离'}]}];
  const ctx = {state:{pendingRecovery:recovery,recoveryLog:[recovery],brownfield:{worktreePath:root,headCommitSha:git('rev-parse','HEAD')}},
    tracer:{log(){}},ac:new AbortController(),resolveSupervisor:()=>({chat:async input=>{
      requests.push(JSON.parse(input.messages[1].content));
      return {content:JSON.stringify(responses.shift())};
    }})};
  const feedback = 'Tests.cs:1 Expected: True';
  const cards = await planRepair(ctx,tasks,feedback);
  assert.match(requests[1].more[0].text,/Speed = 8/u);
  assert.equal(cards[0].owner,'C');
  assert.match(cards[0].reason,/绝对距离/u);
  assert.deepEqual(cards[0].writePaths,['Core.cs']);
  assert.equal(recovery.assignments.length,2);
  recovery.occurrence = 3;
  ctx.resolveDiagnosticReview = ()=>({chat:async()=>({content:JSON.stringify({action:'advise',reason:'独立反例'})})});
  responses.push({action:'repair',taskIds:['core'],reason:'核查漂移'});
  assert.equal((await planRepair(ctx,tasks,feedback))[0].id,'core');
  assert.equal(requests.at(-1).independentAdvice,'独立反例');
  recovery.occurrence = 1;
  responses.push({action:'inspect',paths:['../secret.cs']});
  await assert.rejects(planRepair(ctx,tasks,feedback),/范围/u);
  responses.push({action:'repair',taskIds:['core'],reason:'x',assignments:[{taskId:'core',owner:'B'}]});
  await assert.rejects(planRepair(ctx,[{...tasks[0],fixedOwner:true},tasks[1]],feedback),/固定负责人/u);
});

test('Unity scene errors route past the NUnit wrapper but standalone runner failures stay with its owner',async()=>{
  const feedback = [
    '- FAIL DrillFlowTests.Entry: UnityException',
    'HarborSceneBuilder..ctor () (at Assets/Scene.cs:22)',
    'file:///D:/temp/scripts/run-unity-tests.mjs:38\r',
    '    at run (file:///D:/temp/scripts/run-unity-tests.mjs:38:24)\r',
    '    at file:///D:/temp/scripts/run-unity-tests.mjs:41:1',
  ].join('\r\n');
  const cards = [tasks[2],{...card('scene','B',['Assets/Scene.cs']),dependsOn:['runner']}];
  const selected = await planRepair({state:{}},cards,feedback);
  assert.deepEqual(selected.map(t=>[t.id,t.dependsOn]),[['scene',[]]]);
  const runner = await planRepair({state:{}},cards,'file:///D:/temp/scripts/run-unity-tests.mjs:38');
  assert.deepEqual(runner.map(t=>t.id),['runner']);
});

test('Unity compiler diagnostics select source owners without introducing a dependency on the test harness', async()=>{
  const cards = [tasks[2],{...card('physics','B',['Assets/CargoPhysics.cs']),dependsOn:['runner']},
    card('other','D',['Assets/Other.cs'])];
  const wrapper = [
    'command=node scripts/run-unity-tests.mjs，exitCode=1',
    'file:///D:/temp/scripts/run-unity-tests.mjs:38',
    '    at run (file:///D:/temp/scripts/run-unity-tests.mjs:38:24)',
    '    at file:///D:/temp/scripts/run-unity-tests.mjs:40:1',
  ];
  const diagnose = async lines => (await planRepair({state:{}},cards,[...lines,...wrapper].join('\r\n')))
    .map(t=>[t.id,t.dependsOn]);
  const error = 'Assets\\CargoPhysics.cs(37,44): error CS0619: GetInstanceID is obsolete';
  assert.deepEqual(await diagnose([error,error]),[['physics',[]]]);
  assert.deepEqual(await diagnose([error,'Assets/Other.cs(4,5): error CS0019: invalid operator']),
    [['physics',[]],['other',[]]]);
  assert.deepEqual(await diagnose([]),[['runner',[]]]);
  assert.deepEqual(await diagnose([error,'Error: parse failed in scripts/run-unity-tests.mjs']),
    [['runner',[]],['physics',['runner']]]);
});

test('a scoped no-write split can consult the supervisor while actual boundary errors stay blocked',async()=>{
  for (const [splitRequest,error,expected] of [
    [true,'TASKFLOW_SPLIT 请转交，文件超出当前写入范围',1],
    [true,'TASKFLOW_SPLIT 需要先补齐两个输入测试依赖，均超出本卡写入权限。',1],
    [true,'TASKFLOW_SPLIT EACCES 文件权限不足',0],
    [false,'TASKFLOW_SPLIT 请转交，文件超出当前写入范围',0],
  ]) {
    const state = {workers:[],receipts:[],fallbackIds:[],completedTaskIds:new Set()};
    let consults = 0;
    await operateTeam({state,tasks:[tasks[0]],width:1,select:xs=>xs,cleanup(){},
      dispatch(){},save(){},summary:w=>w,merge:()=>[],head:()=>String(consults),
      run:async task=>({taskId:task.id,status:'failed',receipts:[],splitRequest,error}),
      supervise:()=>{consults++;return {action:'hold',reason:'checked'};}});
    assert.equal(consults,expected);
  }
});

test('repair can promote a queued owner and recall a second owner without lending any files',async()=>{
  const order=[];
  const state={workers:[],receipts:[],fallbackIds:[],completedTaskIds:new Set()};
  const panel={...tasks[1],dependsOn:['core']};
  const roster=[tasks[0],panel,{...tasks[2],dependsOn:['panel']}];
  const failure=await operateTeam({state,tasks:[tasks[0],panel],roster,repair:true,width:1,
    select:xs=>xs.slice(0,1),cleanup(){},dispatch(){},save(){},summary:w=>w,merge:()=>[],head:()=>String(order.length),
    run:async task=>{
      order.push(task.id);
      assert.deepEqual(task.writePaths,roster.find(row=>row.id===task.id).writePaths);
      return {taskId:task.id,status:order.length===1?'failed':'passed',receipts:[],splitRequest:true,error:'TASKFLOW_SPLIT 超出本卡写入权限'};
    },supervise:({team})=>{
      assert.equal(team.find(t=>t.id==='panel').canAssist,true);
      return {action:'assist',taskIds:['panel','runner'],reason:'先补依赖'};
    }});
  assert.equal(failure,null);
  assert.deepEqual(order,['core','panel','runner','core']);
});

test('a blocked repair enlists a previously accepted owner and resumes without replaying unrelated work',async()=>{
  const order = [];
  const state = {workers:[],receipts:[],fallbackIds:[],completedTaskIds:new Set()};
  const failure = await operateTeam({state,tasks:[tasks[1]],roster:tasks,width:1,select:xs=>xs,cleanup(){},
    dispatch(){},save(){},summary:w=>w,merge:()=>[],head:()=>String(order.length),
    run:async task=>{
      order.push(task.id);
      return {taskId:task.id,status:order.length===1?'failed':'passed',receipts:[],error:'Core.cs needs change'};
    },supervise:()=>({action:'assist',taskId:'core',reason:'修复受力'})});
  assert.equal(failure,null);
  assert.deepEqual(order,['panel','core','panel']);
});

test('Unity auto-start only rebinds a configured local status session',()=>{
  const repo = path.resolve('project');
  const server = {id:'unity-mcp',command:path.resolve('unity.exe'),transport:'stdio',args:['mcp','--project-path',repo]};
  const probes = ['editor.status','console.status'].map(tool=>({serverId:server.id,tool}));
  assert.equal(supportsUnitySession(server,probes,repo),true);
  assert.equal(supportsUnitySession(server,probes,path.resolve('other')),false);
  assert.equal(supportsUnitySession({...server,command:'unity'},probes,repo),false);
  assert.equal(supportsUnitySession(server,[...probes,{serverId:server.id,tool:'editor.quit'}],repo),false);
  assert.equal(infrastructureAction({brownfield:{headCommitSha:'B',testResult:{commitSha:'A',stderr:'EBUSY'}}},''),'hold');
});

test('green stability and click tests still need independent evidence',()=>{
  const scan = content=>unityReviewRisks([{path:'Assets/Tests/Exercise.cs',content}]);
  const sample = 'public void RoughTrials() { Assert.IsTrue(review.Stable); }';
  assert.match(scan(sample),/RoughTrials.*绝对偏差/u);
  assert.equal(scan(sample.replace('}', 'Assert.Less(Vector3.Distance(a,b), 15f); }')),'');
  assert.match(scan('button.onClick.Invoke();'),/桌面/u);
  assert.match(scan('Shader.Find("X");'),/着色器/u);
});

test('continuous dispatch can resolve two worker interruptions but never retries uncertain work',async()=>{
  for (const uncertain of [false,true]) {
    let calls=0;
    const state={workers:[],receipts:[],fallbackIds:[],completedTaskIds:new Set()};
    const job=operateTeam({state,tasks:[tasks[0]],workerRounds:3,width:1,select:xs=>xs,cleanup(){},
      dispatch(){},save(){},summary:w=>w,merge:()=>[],head:()=>String(calls),
      run:async task=>({taskId:task.id,uncertain,status:++calls===3?'passed':'failed',receipts:[],error:'compile'}),
      supervise:()=>({action:'retry',reason:'fix'})});
    if (uncertain) await assert.rejects(job,/未确认/u);
    else assert.equal(await job,null);
    assert.equal(calls,uncertain?1:3);
  }
});

test('shutdown noise cannot hide TAP, NUnit or compiler failures in long logs',()=>{
  for (const failure of ['not ok 1 - crane moves','- FAIL Hoist: Expected: True','Assets/Lift.cs(1,2): error CS0117']) {
    const result = {ok:false,stderr:'abort_threads: Failed aborting',stdout:'x'.repeat(3500)+'\n'+failure+'\n'+'y'.repeat(3500)};
    const state = {brownfield:{testResult:result}};
    assert.equal(infrastructureAction(state,'failed'),null);
    assert.ok(testOutput(result).includes(failure));
    assert.notEqual(failureKey(state,'api_test','exit 1'),failureKey({brownfield:{}},'api_test','exit 1'));
    result.stderr += '\nlicense denied';
    assert.equal(infrastructureAction(state,'failed'),'hold');
  }
});

test('a real failed case overrides shutdown chatter but ambiguous shutdown alone stays bounded',()=>{
  const result = {ok:false,stderr:'abort_threads: Failed aborting',stdout:'not ok 2 - unload'};
  const state = {brownfield:{testResult:result}};
  assert.equal(infrastructureAction(state,'failed'),null);
  result.stdout = '';
  assert.equal(infrastructureAction(state,'failed'),'recheck');
  result.timedOut = true;
  assert.equal(infrastructureAction(state,'权限不足'),'hold');
});

test('design rework stops on an identical contract and blocker, but accepts changed evidence',()=>{
  const state = {taskPlan:{architecture:{overview:'local'},tasks:[{id:'A',writePaths:['a.js'],acceptance:['detect']}]},
    designReview:{blockingFindings:[{target:'A',title:'missing tests',detail:'check boundary'}]}};
  const key = designEvidenceKey(state,'head','planning');
  assert.ok(key);
  state.taskPlan.tasks[0].estimate = {hours:4};
  assert.equal(designEvidenceKey(state,'head','planning'),key);
  assert.notEqual(designEvidenceKey(state,'new','planning'),key);
  assert.notEqual(designEvidenceKey(state,'head','design_review'),key);
  state.taskPlan.tasks[0].acceptance.push('boundary');
  assert.notEqual(designEvidenceKey(state,'head','planning'),key);
  state.designReview.blockingFindings = [];
  assert.equal(designEvidenceKey(state,'head','planning'),null);
});

test('incomplete reviews share one attempt per candidate despite changed wording and seat order',()=>{
  const state = {brownfield:{headCommitSha:'A'},review:{verdict:'incomplete'},recoveryLog:[]};
  const plan = {targetNodeId:'review',maxRounds:2};
  function check(title) {
    state.review.issues = [{originalSeverity:'blocking',target:'tests.js',title}];
    const row = recoveryDecision({state},'review',Error(title),plan);
    state.recoveryLog.push(row);
    return row.action;
  }
  assert.equal(check('missing endpoints'),'review');
  assert.equal(check('入口空缺'),'hold');
  state.brownfield.headCommitSha = 'B';
  assert.equal(check('入口空缺'),'review');
  state.brownfield.headCommitSha = 'A';
  assert.equal(check('未覆盖起点'),'hold');
});

test('review evidence includes pinned unchanged tests, excludes private files and duplicate sources',async t=>{
  const root = await temp(t);
  const git = (...args)=>execFileSync('git',args,{cwd:root,windowsHide:true,encoding:'utf8'}).trim();
  git('init','-q');
  await writeFile(path.join(root,'acceptance.test.mjs'),'original');
  await writeFile(path.join(root,'.env'),'private');
  git('add','-f','acceptance.test.mjs','.env');
  git('-c','user.name=QA','-c','user.email=q@local.invalid','commit','-qm','test');
  await writeFile(path.join(root,'acceptance.test.mjs'),'changed');
  const { reviewTestSources } = await import('../lib/agentic/workflow/brownfield-nodes.mjs');
  const bf = {worktreePath:root,headCommitSha:git('rev-parse','HEAD'),inspection:{existingPaths:['.env','acceptance.test.mjs','acceptance.test.mjs']}};
  const files = await reviewTestSources(bf,[]);
  assert.deepEqual(files,[{path:'acceptance.test.mjs',content:'original'}]);
  assert.deepEqual(await reviewTestSources(bf,files),[]);
});

test('executed hangs and Node spec failures route to coding except runner locks',()=>{
  const plan={targetNodeId:'coding',maxRounds:3};
  for (const stdout of ['✖ fails','✔ passed','pytest','dotnet test','node --test']) {
    const testResult={stdout,stderr:'ETIMEDOUT',timedOut:true,actualExecuted:true};
    const state={brownfield:{testResult}};
    const entry=recoveryDecision({state},'api_test',Error('failed'),plan);
    assert.equal(entry.action,'diagnose');
    assert.equal(entry.target,'coding');
    testResult.stderr='EBUSY';
    assert.equal(infrastructureAction(state,''),'recheck');
  }
  const specFail={brownfield:{testResult:{stdout:'✖ multiply failed',stderr:'',timedOut:false,actualExecuted:true}}};
  assert.equal(recoveryDecision({state:specFail},'api_test',Error('failed'),plan).action,'repair');
});

test('same-version recovery allows each new verification once',()=>{
  const state={brownfield:{headCommitSha:'abc'},recoveryLog:[]};
  for (const verificationType of ['probe','browser','supplement','audit_qa']) {
    const plan={targetNodeId:'api_test',probe:true,verificationType,maxRounds:3};
    const decide=()=>recoveryDecision({state},'review',Error('gap'),plan);
    const entry=decide();
    assert.notEqual(entry.action,'hold');
    state.recoveryLog.push({...entry,action:'recheck'});
    assert.equal(decide().action,'hold');
  }
});
