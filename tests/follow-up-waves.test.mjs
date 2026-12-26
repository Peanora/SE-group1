import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createApp} from '../server.mjs';
import {validateFollowUpTasks,queueFollowUpWave,activeFollowUpWave,canAddTasks,completeFollowUpWave} from '../lib/agentic/workflow/follow-up-waves.mjs';
import {supervisorArtifacts} from '../lib/agentic/workflow/supervisor-observations.mjs';
const card={owner:'A',title:'Sum',description:'Improve sum implementation',acceptance:['sum(1,2) equals 3'],writePaths:['a.mjs']};

test('exact scoped cards, locked owner, generated identities and bounded waves',()=>{
  const ctx={run:{dispatchPolicy:'supervisor-v1',maxAutoReworkRounds:8},graph:{},state:{
    taskPlan:{tasks:[{...card,fixedOwner:true}]},directorSpecialists:['B'],brownfield:{worktreePath:process.cwd(),headCommitSha:'base'},
    frozenTestPaths:['test.mjs'],onboarding:{manifest:{externalAssets:[{mount:'models'}]}}}};
  for(const file of ['../x.js','.env.local','models/a.js','Content/ExternalAssets/a.js','test.mjs','dir/','*.js','id_rsa','key.pem','D:/x.js']){
    assert.throws(()=>validateFollowUpTasks(ctx,[{...card,writePaths:[file]}]),file);
  }
  for(const invalid of [{owner:'C'},{owner:'B'},{id:'W1-T1'},{writePaths:['a.js','A.js']}]){
    assert.throws(()=>validateFollowUpTasks(ctx,[{...card,...invalid}]));
  }
  const unlocked={...ctx,state:{...ctx.state,taskPlan:{tasks:[{...card,fixedOwner:false}]},team:{tasks:[]}}};
  const w1=queueFollowUpWave(unlocked,{reason:'first',followUpTasks:[card]},'repair');
  assert.equal(w1.tasks[0].fixedOwner,false);
  completeFollowUpWave(unlocked.state,{headCommitSha:'new0'});
  unlocked.state.team.tasks=w1.tasks;
  assert.equal(validateFollowUpTasks(unlocked,[{...card,owner:'B'}])[0].owner,'B');
  for(let i=1;i<=8;i++){
    const w=queueFollowUpWave(ctx,{reason:'fix',failureKey:'issue'+i,followUpTasks:[card]},'repair');
    assert.equal(w.tasks[0].id,'W'+i+'-T1');
    assert.equal(activeFollowUpWave(structuredClone(ctx.state)).id,w.id);
    assert.equal(canAddTasks(ctx),false);
    assert.throws(()=>completeFollowUpWave(ctx.state,{headCommitSha:'base'}));
    completeFollowUpWave(ctx.state,{headCommitSha:'new'+i});
  }
  assert.equal(canAddTasks(ctx),false);
});
function response(data){return {content:JSON.stringify(data)};}
function choose(facts,heads,interactive){
  if(facts.choices.includes('planning')) return {action:'planning',observeAfter:['planning','review'],directTask:{...card,writePaths:['a.mjs','b.mjs','c.mjs']}};
  if(facts.choices.includes('coding')) return {action:'coding',workers:3,specialists:['B','C'],
    delegate:['B','C'].map(owner=>({owner,taskId:'TASK-001',goal:'Implement '+owner,paths:[owner.toLowerCase()+'.mjs']}))};
  if(facts.failure?.node==='review'){
    if(!facts.humanDecisions?.length) return {action:'ask_human',question:'Repair sum?'};
    heads.push(facts.commit);
    return {action:'add_tasks',followUpTasks:[card]};
  }
  if(facts.choices.includes('release')){
    if(interactive && !facts.humanDecisions?.length) return {action:'ask_human',question:'Improve sum?'};
    heads.push(facts.commit);
    return heads.length===1?{action:'add_tasks',followUpTasks:[card]}:{action:'release'};
  }
  throw Error(JSON.stringify(facts.failure));
}
async function integration(t,interactive){
  const root=await mkdtemp(path.join(os.tmpdir(),'ds-')),repo=path.join(root,'repo');
  await mkdir(repo);
  const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',windowsHide:true}).trim();
  git(repo,'init','-q');
  await writeFile(path.join(repo,'package.json'),JSON.stringify({name:'math',scripts:{test:'node --test'}}));
  for(const id of ['a','b','c']) await writeFile(path.join(repo,id+'.mjs'),'export const sum=(a,b)=>a-b;');
  await writeFile(path.join(repo,'sum.test.mjs'),"import {sum} from './a.mjs'; if(sum(1,2)!==3) throw Error('sum');");
  git(repo,'add','.');
  git(repo,'-c','user.name=QA','-c','user.email=test@example.com','commit','-qm','base');
  const seen=[],heads=[],calls=[];
  async function chat({purpose,messages,nativeTask}){
    calls.push(purpose);
    if(nativeTask){
      seen.push(nativeTask.writePaths.join(','));
      assert.ok(nativeTask.reuseSession);
      if(nativeTask.taskId==='W1-T1') {
        assert.equal(nativeTask.canWrite('a.mjs/sub.js'),false);
        assert.equal(nativeTask.canWrite('b.mjs'),false);
      }
      const expr=nativeTask.taskId==='W1-T1'?'Number(a)+Number(b)':'a+b';
      return {content:'ok',changes:[{path:nativeTask.writePaths[0],content:'export const sum=(a,b)=>'+expr+';'}]};
    }
    if(purpose==='director_next') return response({reason:'check sum',...choose(JSON.parse(messages.at(-1).content),heads,interactive)});
    if(interactive==='repair' && seen.length===3 && purpose.includes('review')) return response({verdict:'fail',summary:'Missing conversion',checklist:[{item:'numeric',status:'fail',note:'a.mjs'}],
      issues:[{severity:'blocking',category:'code_defect',title:'Missing conversion',detail:'a.mjs sum must convert to a number',target:'brownfield-diff.patch',evidence:{path:'brownfield-diff.patch',startLine:1,endLine:1,quote:'diff --git a/a.mjs b/a.mjs'}}]});
    if(purpose.includes('review')) return response({verdict:'pass',summary:'sum correct',issues:[],checklist:[{item:'sum',status:'pass',note:'checked'}]});
    throw Error('unexpected '+purpose);
  }
  const app=await createApp({dataDir:path.join(root,'data'),loadEnv:false,teamEnabled:false,desktopToken:'test',
    desktopWorkflowModels:()=>({resolve:role=>({nativeAgent:role==='coding',model:'stub',chat})})});
  t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true,maxRetries:4});});
  const project=await app.store.create({name:'sum',source:{content:'修复 a.mjs、b.mjs、c.mjs 中的 sum(a,b) 加法函数。'}});
  let run=await app.workflowEngine.startBrownfieldRun(project.id,{targetRepoPath:repo,sourceCommit:git(repo,'rev-parse','HEAD'),
    modelSelection:{executor:'native',model:'stub',targetId:'codex-local'},requirePrdApproval:false,awaitCompletion:true,interactiveSupervisorHold:!!interactive});
  const detail=()=>JSON.stringify([run.automaticDelivery.error,calls,run.brownfieldState.directorLog?.at(-1)]);
  if(interactive){
    assert.equal(run.status,'awaiting_human',detail());
    const challengeId=run.pendingGateChallenge.challengeId;
    run=await app.workflowEngine.humanDecision(project.id,run.id,{challengeId,action:interactive==='repair'?'approve':'revise',feedback:'Improve sum',awaitCompletion:true});
    assert.ok(run.coordination.questions[0].answer);
  }
  assert.equal(run.status,'completed',detail());
  if(interactive==='repair'){
    const entry=run.brownfieldState.recoveryLog.at(-1);
    assert.equal(entry.action,'add_tasks');
    assert.equal(entry.key,run.brownfieldState.followUpWaves[0].failureKey);
  }
  assert.deepEqual(seen.slice(0,3).sort(),['a.mjs','b.mjs','c.mjs']);
  assert.deepEqual(seen.slice(3),['a.mjs']);
  const [h1,h2]=heads;
  assert.notEqual(h1,h2);
  assert.equal(git(run.worktreePath,'merge-base',h1,h2),h1);
  assert.equal(run.brownfieldState.review.candidateCommit,h2);
  assert.equal(run.brownfieldState.brownfield.testResult.commitSha,h2);
  assert.equal(run.nodeTraces.api_test.attempt,2);
  assert.equal(supervisorArtifacts({state:{review:{candidateCommit:h1}}},{commit:h2}).review.status,'stale');
}
test('ABC -> H1 -> targeted W1-T1 -> verified H2 release',t=>integration(t,false));
test('interactive review checkpoint continues exact candidate before W1',t=>integration(t,true));

test('human approval after a failed review returns to repair and reruns verification',t=>integration(t,'repair'));

test('follow-up card, file and acceptance boundaries',()=>{
  const ctx={run:{},state:{taskPlan:{tasks:[card]},brownfield:{worktreePath:process.cwd()}}};
  const rows=Array.from({length:9},(_,i)=>({...card,acceptance:Array(12).fill('check'),
    writePaths:Array.from({length:8},(_,j)=>i+'-'+j+'.js')}));
  assert.equal(validateFollowUpTasks(ctx,rows.slice(0,8)).length,8);
  assert.throws(()=>validateFollowUpTasks(ctx,rows));
  assert.throws(()=>validateFollowUpTasks(ctx,[{...card,writePaths:[...rows[0].writePaths,'extra.js']}]));
  assert.throws(()=>validateFollowUpTasks(ctx,[{...card,acceptance:Array(13).fill('check')}]));
  assert.throws(()=>validateFollowUpTasks(ctx,[{...card,writePaths:['scripts/run-unity-tests.mjs']}]));
  const unityCtx={run:{},state:{repositoryProfile:{engine:'unity'},taskPlan:{tasks:[card]},brownfield:{worktreePath:process.cwd()}}};
  for(const restricted of ['ProjectSettings/GraphicsSettings.asset','ProjectSettings/EditorBuildSettings.asset','Packages/manifest.json','Assets/ExternalAssets/foo.fbx']){
    assert.throws(()=>validateFollowUpTasks(unityCtx,[{...card,writePaths:[restricted]}]),restricted);
  }
});

test('follow-up capacity respects configured rounds, wave limit and consecutive failures',()=>{
  const ctx={graph:{},run:{dispatchPolicy:'supervisor-v1',maxAutoReworkRounds:12,maxFollowUpWaves:10},
    directedLimits:{budgets:{postCoding:12}},state:{brownfield:{worktreePath:process.cwd()},directorRounds:{postCoding:9}}};
  const waves=ctx.state.followUpWaves=Array.from({length:9},()=>({status:'completed',failureKey:null}));
  assert.equal(canAddTasks(ctx),true);
  ctx.run.maxFollowUpWaves=9;
  assert.equal(canAddTasks(ctx),false);
  delete ctx.run.maxFollowUpWaves;
  assert.equal(canAddTasks(ctx),true);
  ctx.state.directorRounds.postCoding=12;
  assert.equal(canAddTasks(ctx),false);
  ctx.state.directorRounds.postCoding=9;
  waves[7].failureKey=waves[8].failureKey='same';
  assert.equal(canAddTasks(ctx),false);
  waves[8].failureKey='different';
  assert.equal(canAddTasks(ctx),true);
});

test('supervisorArtifacts exposes commit-bound runtimeProof and windowsPlayer without host path leakage',()=>{
  const head='a'.repeat(40);
  const state={
    brownfield:{
      headCommitSha:head,
      runtimeProof:{status:'passed',ok:true,verifiedFlowIds:['EXP-01','EXP-02'],missingFlowIds:[],blockers:[],binding:{commitSha:head}},
    },
    windowsPlayer:{commit:head,dir:'E:\\secret\\path',version:'6000.6.5f1',smoke:'window-rendered',exeSha256:'e'.repeat(64),archiveSha256:'b'.repeat(64),frameSha256:'f'.repeat(64)},
  };
  const current=supervisorArtifacts({state},{commit:head});
  assert.equal(current.runtimeProof.status,'current');
  assert.equal(current.runtimeProof.summary.ok,true);
  assert.deepEqual(current.runtimeProof.summary.verifiedFlowIds,['EXP-01','EXP-02']);
  assert.equal(current.windowsPlayer.status,'current');
  assert.equal(current.windowsPlayer.summary.smoke,'window-rendered');
  assert.equal('dir' in current.windowsPlayer.summary,false);
  const stale=supervisorArtifacts({state},{commit:'c'.repeat(40)});
  assert.equal(stale.runtimeProof.status,'stale');
  assert.equal(stale.windowsPlayer.status,'stale');
});

test('mountCandidateExternalAssets and cleanupCandidateWorkspace preserve external asset source files',async t=>{
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } = await import('node:fs');
  const os = await import('node:os');
  const { mountCandidateExternalAssets, cleanupCandidateWorkspace } = await import('../lib/runtime/unity-candidate.mjs');
  const root = mkdtempSync(path.join(os.tmpdir(), 'tf-win-ext-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const extDir = path.join(root, 'ext-assets');
  const repoDir = path.join(root, 'repo');
  const stageDir = path.join(root, 'stage');
  mkdirSync(extDir, { recursive: true });
  mkdirSync(path.join(repoDir, '.taskflow'), { recursive: true });
  mkdirSync(stageDir, { recursive: true });
  writeFileSync(path.join(extDir, 'hero.fbx'), 'mesh-data');
  writeFileSync(path.join(repoDir, '.taskflow', 'project.json'), JSON.stringify({
    version: 1,
    externalAssets: [{ mount: 'Assets/ExternalAssets/Realistic', source: extDir, readOnly: true }],
  }));
  const links = await mountCandidateExternalAssets(repoDir, stageDir);
  assert.ok(links);
  assert.equal(existsSync(path.join(stageDir, 'Assets/ExternalAssets/Realistic/hero.fbx')), true);
  await cleanupCandidateWorkspace(stageDir, links);
  assert.equal(existsSync(stageDir), false);
  assert.equal(existsSync(path.join(extDir, 'hero.fbx')), true);
});

test('advanceAutoReworkRound falls back to coding repair when add_tasks wave touches protected verification paths', async () => {
  const { advanceAutoReworkRound } = await import('../lib/agentic/workflow/brownfield-runner.mjs');
  const logs = [];
  const ctx = {
    run: { dispatchPolicy: 'supervisor-v1', maxAutoReworkRounds: 4 },
    graph: {},
    reworkFeedbackByNode: {},
    tracer: { log: (nodeId, level, kind, msg) => logs.push({ nodeId, level, kind, msg }) },
    state: {
      taskPlan: { tasks: [{ ...card, fixedOwner: false }] },
      directorSpecialists: ['A'],
      frozenTestPaths: ['scripts/run-unity-tests.mjs'],
      brownfield: { worktreePath: process.cwd(), headCommitSha: 'base' },
      reworkHistory: [],
      recoveryLog: [],
    },
  };
  const plan = {
    phase: 'post_coding',
    targetNodeId: 'coding',
    maxRounds: 4,
    retryChecked: true,
    instruction: 'Fix real issues',
    followUp: {
      reason: 'review blockers',
      followUpTasks: [{ ...card, writePaths: ['a.mjs', 'scripts/run-unity-tests.mjs'] }],
    },
  };
  const counts = { preCoding: 0, postCoding: 0 };
  const tracker = {};
  assert.doesNotThrow(() => advanceAutoReworkRound(ctx, plan, 'review', new Error('review fail'), counts, tracker));
  assert.equal(plan.followUp, undefined);
  assert.equal(counts.postCoding, 1);
  assert.equal(logs.some(l => l.kind === 'followup_wave_fallback'), true);
});

test('unity review system prompt documents coding-sandbox Unity Editor boundary', async () => {
  const { buildReviewSystemPrompt } = await import('../lib/agentic/prompts/review.mjs');
  const prompt = buildReviewSystemPrompt(null, { repositoryProfile: { engine: 'unity' } });
  assert.match(prompt, /Do not start Unity/u);
  assert.match(prompt, /\.unity/u);
});
