import {buildDesignReviewMessages} from '../lib/agentic/prompts/design-review.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {normalizeSpec,validateTaskExecutionContracts} from '../lib/agentic/planning.mjs';
import {requiredCoverage} from '../lib/agentic/design-review.mjs';
import {evaluateRequirementCoverage} from '../lib/agentic/requirement-coverage.mjs';
import {snapshotExcerpt} from '../lib/agentic/workflow/snapshot-evidence.mjs';
import {resolveAutoReworkPlan} from '../lib/agentic/workflow/brownfield-runner.mjs';
import {designSnapshot,executeBrownfieldNode,supervisedPaths} from '../lib/agentic/workflow/brownfield-nodes.mjs';
import {artProvenance} from '../lib/agentic/workflow/art-provenance.mjs';
import {assignParentDirMetaOwners,workerWriteScope} from '../lib/agentic/workflow/unity-write-scope.mjs';
import {mergeWorkersIntoIntegration} from '../lib/agentic/parallel-coder.mjs';
import {runAutoMilestoneTeam} from '../lib/agentic/workflow/auto-milestone.mjs';

const repositoryProfile={engine:'unity'};
function temp(t) {
  const root=mkdtempSync(join(tmpdir(),'tf-wave2-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

test('REG-01 missing clause uses append-only repair with full numeric coverage',async()=>{
  const lines=['用户登录后显示个人昵称','管理员可以删除已归档账单','每次交易扣除手续费 375 元'];
  const requirements=lines.map((s,i)=>(i+1)+'. '+s).join('\n');
  const {spec}=normalizeSpec({requirements:lines.slice(0,2).map(title=>({title}))});
  const requirementCoverage=evaluateRequirementCoverage(requirements,{spec});
  assert.equal(requirementCoverage.uncoveredCount,1);
  const state={spec,requirementCoverage};
  const chat=async({messages,purpose})=>{
    assert.equal(purpose,'design_spec_patch');
    const {missing}=JSON.parse(messages[1].content);
    assert.match(missing[0].text,/375/u);
    return {content:JSON.stringify({additions:[{clauseId:missing[0].id,description:lines[2]}]})};
  };
  await executeBrownfieldNode('spec',{}, {state,requirements,resolveLlm:()=>({chat}),run:{},ac:new AbortController(),
    receipts:[],tracer:{registerArtifact(){},recordPrompt(){},log(){},finishNode(){}}});
  assert.deepEqual(state.spec.requirements.slice(0,2),spec.requirements);
  assert.equal(state.requirementCoverage.uncoveredCount,0);
});

test('REG-02 fast HUD allows positive only',()=>{
  assert.deepEqual(requiredCoverage({category:'presentation',title:'HUD 显示按键'},true),['positive']);
});
test('REG-03 interactive and invariant still require negatives',()=>{
  for (const kind of ['input','invariant']) assert.ok(requiredCoverage({kind},true).includes('negative'));
});
test('REG-04 M1 cannot depend on M2-only test or protected writes',()=>{
  const tasks=[{id:'A',milestone:'M1',acceptance:['run FutureTests.cs'],writePaths:['Assets/A.cs']},
    {id:'B',milestone:'M2',writePaths:['Assets/FutureTests.cs']}];
  assert.throws(()=>validateTaskExecutionContracts({tasks,repositoryProfile}),{code:'planning_contract_error'});
  for (const file of ['assets/ExternalAssets/foo','PACKAGES/Manifest.json','ProjectSettings/**']) {
    assert.throws(()=>validateTaskExecutionContracts({repositoryProfile,tasks:[{id:'A',writePaths:[file]}]}),{code:'planning_contract_error'});
  }
});
test('REG-05 large scene returns summary and requested block',()=>{
  const bytes=Buffer.from(Array.from({length:1200},(_,i)=>
    '--- !u!1 &'+i+'\nGameObject:\n  m_Name: Node'+i+'\n  padding: '+'x'.repeat(80)+'\n').join(''));
  assert.ok(bytes.length>102400);
  const result=snapshotExcerpt('Assets/Main.unity',bytes,{detail:'Node1199',round:1});
  assert.equal(result.summary.GameObjects,1200);
  assert.match(result.content,/Node1199/u);
});
test('REG-06 tail input handler survives truncation',()=>{
  const bytes=Buffer.from('x'.repeat(120000)+'\nactiveInputHandler: 2');
  assert.match(snapshotExcerpt('ProjectSettings/ProjectSettings.asset',bytes).content,/activeInputHandler: 2/u);
});
test('REG-07 external catalog needs safe authorized mount',async t=>{
  const source=temp(t),mount='Assets/ExternalAssets';
  writeFileSync(join(source,'index.json'),'{}');
  const ctx={state:{evidenceMounts:[{source,mount,readOnly:true}]},graph:{},ac:new AbortController(),requestedSources:[mount+'/index.json']};
  assert.equal(JSON.parse(await designSnapshot(ctx)).files[0].source,'external_catalog');
  await assert.rejects(designSnapshot({...ctx,state:{}}),{code:'platform_evidence_gap'});
  await assert.rejects(designSnapshot({...ctx,requestedSources:[mount+'/../index.json']}),{code:'platform_evidence_gap'});
});
test('REG-08 mixed supplement spends only snapshot budget before dispatch',async()=>{
  const blockingFindings=[{code:'snapshot_required',path:'Assets/A.cs'},{target:'TASK-001.writePaths'},{code:'qa_coverage'}];
  const ctx={state:{designReview:{blockingFindings}},graph:{sourceCommit:'abc'},ac:new AbortController(),run:{},
    loadSnapshot:async()=>new Map([['Assets/A.cs',Buffer.from('file')]])};
  const counts={planningRework:0};
  const plan=await resolveAutoReworkPlan(ctx,'design_review',[['planning','design_review']],Error('review'),counts,{preCoding:2});
  assert.equal(plan.targetNodeId,'planning');
  assert.equal(counts.planningRework,0);
  assert.equal(counts.snapshotExpansion,1);
});

function staged(t) {
  const worktreePath=temp(t),file='Packages/manifest.json';
  mkdirSync(join(worktreePath,'Packages'));
  writeFileSync(join(worktreePath,file),'{"gltfast":"6"}');
  const artAssets={generatedFiles:[file],provenance:artProvenance(worktreePath,[file],'abc')};
  const bf={inspection:repositoryProfile,worktreePath,enforcedWritePaths:['Assets/A.cs']};
  return {bf,file,check:()=>supervisedPaths({artAssets},bf,[file])};
}
test('REG-09 unchanged gltfast manifest exempted',t=>assert.ok(staged(t).check().includes('Packages/manifest.json')));
test('REG-10 worker manifest overwrite blocked',t=>{
  const {bf,file,check}=staged(t);
  writeFileSync(join(bf.worktreePath,file),'{}');
  assert.throws(check,{code:'worker_supervision_blocked'});
});
test('REG-11 deterministic single parent meta owner across Windows case variants',()=>{
  const tasks=assignParentDirMetaOwners([{id:'B',writePaths:['Assets/UI/B.cs']},{id:'A',writePaths:['assets/ui/A.cs']}]);
  assert.deepEqual(tasks.filter(task=>workerWriteScope(repositoryProfile,task,task.writePaths).isAllowed('Assets/UI.meta')).map(t=>t.id),['A']);
});
test('REG-12 actual Git conflict preserves partial head and patch',async t=>{
  const worktreePath=temp(t);
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org',...args],
    {cwd:worktreePath,windowsHide:true,encoding:'utf8'}).trim();
  git('init','-q');
  const commit=text=>{
    writeFileSync(join(worktreePath,'scene'),text+'\n');
    git('add','scene');
    git('commit','-qm',text);
    return git('rev-parse','HEAD');
  };
  const integrationHead=commit('base');
  const workers=['left','right'].map(taskId=>{
    git('checkout','-q','-b',taskId,integrationHead);
    return {taskId,status:'passed',commitSha:commit(taskId)};
  });
  git('checkout','-q','-b','integration',integrationHead);
  const wt={worktreePath,integrationHead};
  assert.deepEqual(await mergeWorkersIntoIntegration(wt,workers),['scene']);
  assert.equal(workers[1].status,'conflict');
  assert.match(wt.mergeConflict.patch,/right/u);
  assert.notEqual(wt.mergeConflict.partialHead,integrationHead);
  assert.equal(git('status','--porcelain'),'');
});

async function milestones(t,failed) {
  const state={autoMilestone:{enabled:true}};
  if (failed==='visual') state.spec={presentationSpec:{scenarios:[{id:'frame',milestone:'M2',requiredEvidence:['full_frame']}]}};
  const ctx={state,run:{},graph:{targetRepoPath:process.cwd()}};
  state.brownfield=await runAutoMilestoneTeam({ctx,initialWorktree:{worktreePath:temp(t)},
    allTasks:['M1','M2'].map(id=>({id,milestone:id,writePaths:['Assets/'+id+'.cs']})),
    runPass:async({milestone})=>({ok:true,headCommitSha:'abc',testResult:{ok:true},experienceEvaluation:{ok:milestone.id!==failed}})});
  return ctx;
}
test('REG-13 M1 failure prevents M2',async t=>{
  const {state}=await milestones(t,'M1');
  assert.equal(state.brownfield.blockedMilestone,'M1');
  assert.equal(state.milestones.length,1);
});
test('REG-14 passing repository test cannot clear final experience failure',async t=>{
  const ctx=await milestones(t,'M2');
  const bf=ctx.state.brownfield;
  assert.equal(bf.blockedMilestone,'M2');
  assert.equal(bf.repositoryTestStatus,'passed');
  assert.equal(bf.experienceGateStatus,'blocked');
  for (const node of ['api_test','release']) await assert.rejects(executeBrownfieldNode(node,{},ctx),{code:'milestone_blocked'});
  assert.equal(bf.ok,false);
  assert.equal(ctx.run.releaseFailure.category,'milestone_blocked');
});

test('REG-14 missing final frame blocks even after passing repair tests',async t=>{
  const ctx=await milestones(t,'visual');
  const bf=ctx.state.brownfield;
  assert.equal(bf.blockedMilestone,'M2');
  assert.equal(bf.visualGateStatus,'blocked');
  assert.equal(bf.repositoryTestStatus,'passed');
  await assert.rejects(executeBrownfieldNode('release',{},ctx),{category:'milestone_blocked'});
});

test('retry drops unchanged prose but retains matrix identifiers and new snapshot',()=>{
  const prose='unchanged'.repeat(50000);
  const messages=buildDesignReviewMessages({spec:{requirements:[{id:'REQ-001',description:prose}]},
    taskPlan:{tasks:[{id:'A',description:prose}]},sourceSnapshot:'new evidence',planChanged:false,evidenceChanged:true,
    priorTestPlan:{testMatrix:[{id:'TM-001',scenario:prose}]},priorBlockingFindings:[{code:'qa_coverage'}]});
  assert.ok(messages[1].content.length<2000);
  const payload=JSON.parse(messages[1].content);
  assert.equal(payload.sourceSnapshot,'new evidence');
  assert.equal(payload.priorTestPlan.testMatrix[0].id,'TM-001');
  assert.equal(payload.priorBlockingFindings[0].code,'qa_coverage');
});
