import test from 'node:test';
import assert from 'node:assert/strict';
import {buildRepositoryProfile,resolvePreparationPolicy} from '../lib/agentic/workflow/repository-profile.mjs';
import {nextAssignment,optionalStages} from '../lib/agentic/workflow/director.mjs';
import {runRequirementsMeeting} from '../lib/agentic/meeting.mjs';
import {normalizeTaskDag,normalizeSpec} from '../lib/agentic/planning.mjs';
import {buildPmPlanMessages} from '../lib/agentic/prompts/planning.mjs';
import {buildDesignReviewMessages} from '../lib/agentic/prompts/design-review.mjs';
import {runDesignReviewGate} from '../lib/agentic/design-review.mjs';
import {runDeterministicDesignGuards} from '../lib/agentic/design-guards.mjs';
import {mergeExperienceContract} from '../lib/agentic/spec/experience-contract.mjs';

const requirements = 'Build a full Unity tower defense game';
const repositoryProfile = buildRepositoryProfile({requirements,existingPaths:['ProjectSettings/ProjectVersion.txt','Assets/Tests/a.png']});
const policy = resolvePreparationPolicy({requirements,repoProfile:repositoryProfile});
const experienceContract = {coreLoop:'build',criteria:[{id:'EXP-01',domain:'visual',outcome:'distinct silhouettes',verification:['playmode']}]};
const graph = {nodes:['meeting','spec','planning','design_review','coding'].map(id=>({id,enabled:true,kind:'stage'}))};
const run = {workflowGraph:graph,dispatchPolicy:'supervisor-v1',executionMode:'brownfield'};

test('preparation distinguishes product builds, small Unity fixes, disputes and reserved workflows',()=>{
  assert.equal(repositoryProfile.engine,'unity');
  assert.equal(repositoryProfile.assetInventory.textures,0);
  assert.equal(policy.mode,'compact');
  assert.equal(resolvePreparationPolicy({requirements:'Fix camera.cs in game',repoProfile:repositoryProfile}).mode,'fast');
  assert.equal(resolvePreparationPolicy({requirements:'多模块后台管理'}).mode,'compact');
  assert.equal(resolvePreparationPolicy({requirements:'需求冲突'}).mode,'deliberate');
  assert.equal(resolvePreparationPolicy({run:{approach:'deliberate'}}).mode,'deliberate');
  assert.deepEqual(optionalStages({...run,workflowVersionId:'v1'}),[]);
  const human = structuredClone(run);
  human.workflowGraph.nodes[0].requireHumanApproval=true;
  assert.ok(!optionalStages(human).includes('meeting'));
});

test('required stages cannot be omitted by supervisor or direct fast plan',async()=>{
  const state={preparationPolicy:policy};
  const ctx={graph,state,run:{...run,brownfieldState:state},tracer:{log(){},registerArtifact(){}},
    guardedResolveLlm:()=>assert.fail('only legal action should run without asking director')};
  assert.deepEqual(optionalStages(ctx.run),[]);
  const pending=new Set(graph.nodes.map(n=>n.id));
  for (const {id} of graph.nodes) {
    state.directorFastPlan={skipDesignReview:true};
    assert.equal(await nextAssignment(ctx,pending),id);
    pending.delete(id);
  }
});

test('one kickoff receipt, real decisions, no phantom evidence, stable spec and prompt handoff',async()=>{
  const calls=[];
  const meeting=await runRequirementsMeeting({requirements,repositoryProfile,compactKickoff:true,llm:{chat:async({purpose})=>{
    calls.push(purpose);
    return {receipt:{purpose},content:JSON.stringify({inScope:[{title:'game',requirement:requirements,sourceBasis:requirements,sourceIds:['SRC-01']}],
      decisions:[{topic:'controls',resolution:'mouse'}],experienceContract})};
  }}});
  assert.deepEqual(calls,['meeting_compact_kickoff']);
  assert.equal(meeting.mode,'compact_kickoff');
  assert.equal(meeting.prd.inScope[0].evidenceVerified,true);
  assert.match(meeting.minutesMarkdown,/mouse/u);
  for (const key of ['consensusVotes','critiques','seatOutputs']) assert.deepEqual(meeting[key],[]);
  const merged=mergeExperienceContract(meeting.prd.experienceContract,null);
  const {spec}=normalizeSpec({experienceContract:merged},requirements);
  assert.equal(spec.experienceContract.criteria[0].id,'EXP-01');
  const healed=mergeExperienceContract(
    { criteria: [{ id: 'EXP-01', outcome: '..EXP-06 truncated fragment' }] },
    { criteria: [{ id: 'EXP-01', outcome: 'Complete playable Chinese menu and free-look district loop' }] },
  );
  assert.equal(healed.criteria[0].outcome, 'Complete playable Chinese menu and free-look district loop');
  const opts={spec,requirements,repositoryProfile,repository:{},taskPlan:{tasks:[]},executionMode:'brownfield'};
  for (const build of [buildPmPlanMessages,buildDesignReviewMessages]) assert.match(JSON.stringify(build(opts)),/EXP-01/u);
});

const a='Assets/Tests/A.asmdef';
const b='Assets/Tests/B.asmdef';
function issues(tasks,contract,existingPaths=[a]) {
  return runDeterministicDesignGuards({repositoryProfile,existingPaths,taskPlan:{tasks},experienceContract:contract}).blockingFindings.map(f=>f.id);
}

test('assembly guard distinguishes baseline conflicts, planned collisions, edits, references and nested folders',()=>{
  assert.deepEqual(issues([{writePaths:[b]}]),['DR-U01']);
  assert.deepEqual(issues([{writePaths:[a]},{writePaths:[b]}],null,[]),['DR-U02']);
  assert.deepEqual(issues([{writePaths:[a,'Assets/Tests/Feature/A.asmdef'],inputs:[b]}]),[]);
});

test('experience ownership, verification, Core opt-out and zero-call revise report',async()=>{
  const task={id:'TASK-001',experienceIds:['EXP-01']};
  assert.deepEqual(issues([],experienceContract),['DR-X01','DR-X02']);
  assert.deepEqual(issues([task],experienceContract),['DR-X02']);
  const normalized = normalizeTaskDag([{...task,title:'Visuals',writePaths:['Assets/Art.cs']}],{requirements:[]},{repository:{}});
  assert.deepEqual(issues(normalized,experienceContract),['DR-X02']);
  assert.deepEqual(issues([{...task,acceptance:['EXP-01 check rendered silhouettes']}],experienceContract),[]);
  assert.deepEqual(issues([{writePaths:['Assets/Core.cs']}]),[]);
  const report=await runDesignReviewGate({repositoryProfile,requirements,spec:{experienceContract,requirements:[]},
    executionMode:'brownfield',taskPlan:{tasks:[]},llm:{chat:()=>assert.fail('unexpected model call')}});
  assert.equal(report.verdict,'revise');
  assert.equal(report.receipts.length,0);
  assert.match(report.designReviewMarkdown,/DR-X01/u);
});
