import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolvePresentationProfile, normalizePresentationSpec, mergePresentationSpec, presentationSummaryForTask } from '../lib/agentic/spec/presentation-spec.mjs';
import { runDeterministicDesignGuards } from '../lib/agentic/design-guards.mjs';
import { workerExperience } from '../lib/agentic/workflow/worker-context.mjs';
import { normalizeSpec, renderSpecMarkdown, normalizeTaskDag, normalizePlanningMetadata, generatePmTaskPlan } from '../lib/agentic/planning.mjs';
import { buildSpecMessages } from '../lib/agentic/prompts/spec.mjs';
import { buildPmPlanMessages } from '../lib/agentic/prompts/planning.mjs';
import { buildAutoMilestonePlanningPromptNote, runAutoMilestoneTeam, executeMilestoneWithAutoRepair } from '../lib/agentic/workflow/auto-milestone.mjs';
import {
  deriveCodingRetryFeedback,
  enforceMilestoneCompletion,
  hasCompletedAllMilestones,
  nextUnfinishedMilestone,
  resolvePendingMilestone,
  shouldRunMilestoneTeam,
} from '../lib/agentic/workflow/brownfield-nodes.mjs';
import { evaluateRuntimeProof, resolveRuntimeProofPolicy } from '../lib/agentic/workflow/runtime-proof.mjs';
import { formatVisualQaReviewBlock } from '../lib/agentic/workflow/visual-qa-loop.mjs';
import { normalizeProjectManifest } from '../lib/runtime/project-manifest.mjs';

const experienceIds = ['EXP-01'];
const mode = id => ({id,inputOwner:'player',focusPolicy:'Locked',allowedActions:['pause']});
const presentation = {
  version:1, profile:'rich', visualSystem:{consistencyRules:['contrast']},
  surfaces:[{id:'game',experienceIds},{id:'menu',experienceIds:['EXP-02']}],
  interactionModel:{initialMode:'play',modes:[mode('play'),mode('menu')],
    transitions:[{from:'play',action:'pause',to:'menu',experienceIds}]},
  spatialOrLayoutArchitecture:[{surfaceId:'game'},{surfaceId:'menu'}],
  stateToViewBindings:[{surfaceId:'game',observableResult:'score',experienceIds}],
  renderingAndAssetIdiom:{assets:[{id:'hero',sourceRef:'hero.png',preserve:['scale'],verificationScenarioId:'play'}]},
  scenarios:[{id:'play',milestone:'M1',experienceIds,requiredEvidence:['full_frame']},
    {id:'pause',milestone:'M2',experienceIds:['EXP-02'],requiredEvidence:['input_trace']}],
};
const tasks = [{id:'TASK-001',milestone:'M1',experienceIds,scenarioIds:['play']},{id:'TASK-002',milestone:'M2'}];
const plan = {planningStrategy:'vertical_first',tasks};
function findings(p,taskPlan=plan,opts={}) {
  return runDeterministicDesignGuards({spec:{presentationSpec:p},experienceContract:{criteria:[{id:'EXP-01'}]},taskPlan,...opts})
    .blockingFindings.filter(f=>f.id.startsWith('DR-P'));
}

test('profiles and single-call spec / planning handoff',()=>{
  for (const [requirements,profile] of [['CLI tool','none'],['HTTP API only','none'],['headless library','none'],
    ['修复按钮颜色','minimal'],['Web app','standard'],['desktop app','standard'],['Unity 3D game','rich']]) {
    assert.equal(resolvePresentationProfile({requirements}),profile);
    assert.equal(JSON.stringify(buildSpecMessages({requirements})).includes('presentationSpec'),profile!=='none');
  }
  assert.equal(resolvePresentationProfile({repositoryProfile:{productKind:'library',engine:'unity'}}),'none');
  const {spec}=normalizeSpec({title:'demo',requirements:[{title:'game'}],presentationSpec:presentation});
  assert.match(renderSpecMarkdown(spec),/表现与交互架构规格/);
  const prompt=JSON.stringify(buildPmPlanMessages({spec,requirements:'game'}));
  assert.match(prompt,/vertical_first/);
  assert.match(prompt,/Locked/);
  assert.deepEqual(normalizeTaskDag([{...tasks[0],title:'play'}],spec)[0].scenarioIds,['play']);
  const note=buildAutoMilestonePlanningPromptNote({enabled:true});
  assert.match(note,/Walking Skeleton/);
  assert.doesNotMatch(note,/Do not compress/);
});

test('model plan retains strategy, milestone ownership and worker focus in one call',async()=>{
  const {spec}=normalizeSpec({title:'game',requirements:[{title:'play'}],presentationSpec:presentation});
  const milestones=[{id:'M1',leadTaskId:'TASK-001'}];
  const raw={...plan,milestones,tasks:tasks.map((t,i)=>({...t,title:'play '+i,writePaths:['src/game'+i+'.js']}))};
  let calls=0;
  const result=await generatePmTaskPlan({spec,requirements:'game',repository:{existingPaths:[]},
    llm:{chat:async()=>{calls++;return {content:JSON.stringify(raw)};}}});
  assert.equal(calls,1);
  assert.deepEqual(result.milestones,milestones);
  assert.equal(result.planningStrategy,'vertical_first');
  assert.deepEqual(findings(spec.presentationSpec,result),[]);
  const context=workerExperience(spec,{tasks:[result.tasks[0]]});
  assert.equal(context.presentationSpec.interactionModel.modes[0].focusPolicy,'Locked');
});

test('strategy and milestone metadata stay optional',()=>{
  assert.deepEqual(normalizePlanningMetadata({planningStrategy:'invalid'}),{});
  for (const planningStrategy of ['vertical_first','hybrid','single_dev','module_parallel']) {
    const data={planningStrategy,milestones:[{id:'M1',leadTaskId:'TASK-001'}]};
    assert.deepEqual(normalizePlanningMetadata(data),data);
  }
});

test('approved surfaces survive merge and task slices retain global focus and transitions',()=>{
  assert.equal(normalizePresentationSpec({}),undefined);
  assert.equal(normalizePresentationSpec({profile:'none'}),undefined);
  const p=mergePresentationSpec(presentation,{profile:'standard',surfaces:[{id:'game',purpose:'play'},{id:'extra'}]});
  assert.equal(p.surfaces.length,3);
  assert.equal(p.profile,'rich');
  const view=workerExperience({presentationSpec:p},{tasks:[tasks[0]]}).presentationSpec;
  assert.equal(view.interactionModel.initialMode,'play');
  assert.equal(view.interactionModel.modes[1].focusPolicy,'Locked');
  assert.equal(view.interactionModel.transitions[0].to,'menu');
  assert.deepEqual(view.visualSystem.consistencyRules,['contrast']);
  assert.deepEqual(view.surfaces.map(s=>s.id),['game']);
  assert.equal(view.spatialOrLayoutArchitecture.length,1);
  assert.equal(view.renderingAndAssetIdiom.assets.length,1);
  assert.equal(presentationSummaryForTask(p,{milestone:'M2'}).renderingAndAssetIdiom.assets.length,0);
  assert.equal(presentationSummaryForTask(p,{}).scenarios.length,2);
});

test('legacy opt-in and valid vertical plan',()=>{
  assert.deepEqual(findings(undefined),[]);
  assert.deepEqual(findings(presentation),[]);
  for (const opts of [{enforcePresentationSpec:true},{presentationProfile:'rich'}])
    assert.equal(findings(undefined,plan,opts)[0].id,'DR-P01');
});

for (const [id,mutate] of [
  ['02',p=>{p.scenarios[0].experienceIds=[];p.surfaces[0].experienceIds=[];}],
  ['03',p=>delete p.interactionModel.initialMode],
  ['03',p=>p.interactionModel.transitions.pop()],
  ['03',p=>p.interactionModel.transitions[0].from='ghost'],
  ['04',p=>p.interactionModel.modes.push(mode('play'))],
  ['04',p=>delete p.interactionModel.modes[0].focusPolicy],
  ['05',p=>p.stateToViewBindings[0].surfaceId='ghost'],
  ['06',p=>delete p.renderingAndAssetIdiom.assets[0].preserve],
  ['06',p=>p.renderingAndAssetIdiom.assets[0].verificationScenarioId='ghost'],
  ['07',p=>p.scenarios[0].requiredEvidence=['log']],
  ['08',(_,q)=>q.tasks.pop()],
  ['09',(_,q)=>q.tasks[0].dependsOn=['TASK-002']],
  ['10',(_,q)=>q.tasks.shift()],
  ['10',(_,q)=>q.tasks.push(...Array.from({length:3},()=>({milestone:'M1'})))],
]) test('DR-P'+id+' '+mutate,()=>{
  const [p,q]=structuredClone([presentation,plan]);
  mutate(p,q);
  assert.ok(findings(p,q).some(f=>f.id==='DR-P'+id && f.target===(Number(id)<8?'spec':'planning')));
});

function workspace(t) {
  const worktreePath=mkdtempSync(join(tmpdir(),'vertical-'));
  t.after(()=>rmSync(worktreePath,{recursive:true,force:true}));
  return {worktreePath};
}

test('required frames fail even after build repair, legacy absence stays optional',async t=>{
  for (const state of [{},{spec:{presentationSpec:presentation}},{onboarding:{manifest:{visualPolish:{requireMilestoneScreenshots:true}}}}]) {
    let count=0;
    const {summaryRow}=await executeMilestoneWithAutoRepair({ctx:{state},integrationWt:workspace(t),
      milestone:{id:'M1',index:1,tasks},total:2,runPass:async()=>({ok:++count>1,headCommitSha:'abc'})});
    assert.equal(summaryRow.ok,!state.spec&&!state.onboarding);
    if (!summaryRow.ok) assert.deepEqual(summaryRow.visualQa.blockingIssues,['里程碑缺少必需的实机完整画面截图证据']);
  }
});

test('fresh frames are mandatory on successful builds including explicit final gates',async t=>{
  for (const evidence of ['full_frame','motion_sequence']) {
    const state={spec:{presentationSpec:{scenarios:[{milestone:'M1',requiredEvidence:[evidence]}]}}};
    const result=await runAutoMilestoneTeam({ctx:{state,graph:{targetRepoPath:process.cwd()}},initialWorktree:workspace(t),
      allTasks:tasks,runPass:async()=>({ok:true,headCommitSha:'abc',receipts:['pass']})});
    assert.equal(result.blockedMilestone,'M1');
    assert.equal(result.ok,false);
    assert.equal(result.receipts.length,2);
    const gate=state.milestones[0].visualQa;
    assert.equal(gate.initial.screenshotCount,0);
    assert.equal(gate.ok,false);
  }
  const manifest=normalizeProjectManifest({visualPolish:{requireMilestoneScreenshots:true}});
  const result=await executeMilestoneWithAutoRepair({ctx:{state:{onboarding:{manifest}}},integrationWt:workspace(t),
    milestone:{id:'M2',index:2,tasks},total:2,runPass:async()=>({ok:true,headCommitSha:'abc'})});
  assert.equal(result.summaryRow.ok,false);
});

test('failed M1 stops M2 unless explicitly overridden',async t=>{
  for (const blockOnMilestoneFailure of [undefined,false]) {
    const state={autoMilestone:{enabled:true,blockOnMilestoneFailure}};
    const result=await runAutoMilestoneTeam({ctx:{state,graph:{targetRepoPath:process.cwd()}},initialWorktree:workspace(t),
      allTasks:tasks,runPass:async({milestone})=>({ok:milestone.id==='M2',headCommitSha:'abc',receipts:[milestone.id]})});
    assert.equal(result.blockedMilestone,blockOnMilestoneFailure===false?undefined:'M1');
    assert.equal(result.ok,blockOnMilestoneFailure===false);
    assert.equal(state.milestones.length,blockOnMilestoneFailure===false?2:1);
    assert.deepEqual(result.receipts,blockOnMilestoneFailure===false?['M1','M1','M2']:['M1','M1']);
  }
});

test('composited capture is opt-in and fingerprinted',()=>{
  const resolve=flag=>resolveRuntimeProofPolicy({manifest:normalizeProjectManifest({runtimeProof:{required:true,requireCompositedFrame:flag}})});
  assert.equal(resolve(false).policyFingerprint,resolve(undefined).policyFingerprint);
  assert.notEqual(resolve(true).policyFingerprint,resolve(false).policyFingerprint);
  for (const captureSource of [undefined,'camera_only','composited_window','headless_browser']) {
    const result=evaluateRuntimeProof({schemaVersion:1,runtime:'web',target:'browser',commitSha:'a'.repeat(40),executionId:'run',buildOk:true,bootOk:true,ok:true,
      evidenceLevel:'L3',flows:[{id:'play',ok:true,after:1}],playerExperience:{captureSource}},{policy:resolve(true),candidateCommit:'a'.repeat(40),executionId:'run'});
    assert.equal(result.ok,['composited_window','headless_browser'].includes(captureSource),result.blockers.join());
    assert.equal(result.binding.evidenceLevel,'L3');
  }
});

test('enforceMilestoneCompletion prevents follow-up waves from bypassing unfinished M1..M4 milestones',()=>{
  const planTasks=[
    {id:'TASK-001',milestone:'M1',writePaths:['a.cs'],dependsOn:[]},
    {id:'TASK-002',milestone:'M2',writePaths:['b.cs'],dependsOn:['TASK-001']},
    {id:'TASK-003',milestone:'M3',writePaths:['c.cs'],dependsOn:['TASK-002']},
  ];
  const state={
    autoMilestone:{enabled:true,maxMilestones:8},
    taskPlan:{tasks:planTasks},
    milestones:[{milestoneId:'M1',ok:false,milestoneGateStatus:'blocked'}],
  };
  const run={};
  assert.equal(nextUnfinishedMilestone(state),'M1');
  const waveBf={ok:false,headCommitSha:'2c186d4',testResult:{ok:false}};
  assert.throws(()=>enforceMilestoneCompletion({state,run},waveBf),err=>err?.code==='milestone_blocked');
  assert.equal(state.blockedMilestone,'M1');
  assert.equal(run.blockedMilestone,'M1');

  state.milestones=[{milestoneId:'M1',ok:true,milestoneGateStatus:'passed'}];
  assert.equal(nextUnfinishedMilestone(state),'M2');
  const m1OnlyBf={ok:true,headCommitSha:'3d297e5',testResult:{ok:true}};
  assert.throws(()=>enforceMilestoneCompletion({state,run},m1OnlyBf),err=>err?.code==='milestone_blocked');
  assert.equal(state.blockedMilestone,'M2');

  state.milestones=[
    {milestoneId:'M1',ok:true,milestoneGateStatus:'passed'},
    {milestoneId:'M2',ok:true,milestoneGateStatus:'passed'},
    {milestoneId:'M3',ok:true,milestoneGateStatus:'passed'},
  ];
  assert.equal(nextUnfinishedMilestone(state),null);
  enforceMilestoneCompletion({state,run},{ok:true,headCommitSha:'4e3a8f6'});
  assert.equal(state.blockedMilestone,undefined);
  assert.equal(run.blockedMilestone,undefined);
});

test('resolvePendingMilestone returns null on fresh round-1 coding without brownfield state', () => {
  const freshState = {
    autoMilestone: { enabled: true, maxMilestones: 4 },
    taskPlan: { tasks: [{ id: 'T1', milestone: 'M1' }, { id: 'T2', milestone: 'M2' }] },
  };
  assert.equal(resolvePendingMilestone(freshState), null);
  assert.equal(freshState.blockedMilestone, undefined);

  const resumedState = {
    ...freshState,
    brownfield: { headCommitSha: 'abcdef123456' },
    milestones: [{ milestoneId: 'M1', ok: true, milestoneGateStatus: 'passed' }],
  };
  assert.equal(resolvePendingMilestone(resumedState), 'M2');
  assert.equal(resumedState.blockedMilestone, 'M2');
});

test('post-review coding retry derives feedback from blockingCodeDefects and does not restart completed milestones', () => {
  const allTasks = [
    { id: 'T1', milestone: 'M1', writePaths: ['a.cs'], dependsOn: [] },
    { id: 'T2', milestone: 'M2', writePaths: ['b.cs'], dependsOn: ['T1'] },
  ];
  const state = {
    autoMilestone: { enabled: true, maxMilestones: 4 },
    taskPlan: { tasks: allTasks },
    brownfield: { headCommitSha: 'd8dc796059bab9ede4e2f31aee84cfbae3b3ca08' },
    milestones: [
      { milestoneId: 'M1', ok: true, milestoneGateStatus: 'passed' },
      { milestoneId: 'M2', ok: true, milestoneGateStatus: 'passed' },
    ],
    review: {
      verdict: 'fail',
      openBlockingIssues: 2,
      blockingCodeDefects: [
        { target: 'Assets/Resources/RealisticAssetCatalog.asset', title: '资产目录脚本丢失', detail: 'm_Script 为空' },
        { target: 'Assets/Scripts/World/VehicleWorldSpawner.cs', title: '重绑会话引用过期', symptom: '_registry 未刷新' },
      ],
    },
  };
  const feedback = deriveCodingRetryFeedback(state);
  assert.match(feedback, /RealisticAssetCatalog\.asset/);
  assert.match(feedback, /VehicleWorldSpawner\.cs/);
  assert.equal(resolvePendingMilestone(state), null);
  assert.equal(hasCompletedAllMilestones(state), true);
  assert.equal(shouldRunMilestoneTeam({ state, allTasks, incrementalRework: false, skipCompletedMilestones: true }), false);
  assert.equal(shouldRunMilestoneTeam({ state, allTasks, incrementalRework: false, skipCompletedMilestones: false }), true);
});

test('formatVisualQaReviewBlock injects project-specific presentationSpec contract without hardcoding one game style', () => {
  const visualEvidence = {
    screenshots: [{ path: 'visual-qa/shot_main.png', width: 1280, height: 720, meanLuma: 100, lumaStdDev: 30, isBlankOrUniform: false }],
    blockingIssues: [],
  };
  const realisticSpec = {
    profile: 'rich',
    visualSystem: { direction: '写实都市霓虹雨夜', consistencyRules: ['ACES Tonemapping + Bloom'] },
    renderingAndAssetIdiom: { renderingPath: 'URP HDR + MSAA 4x + Skybox IBL + ReflectionProbe', compositionStrategy: '紧凑沿街立面与天际线封口' },
    spatialOrLayoutArchitecture: [{ surfaceId: 'city', composition: '高密度十字街区', scaleAndConstraints: '楼距 16-20m' }],
  };
  const stylizedSpec = {
    profile: 'rich',
    visualSystem: { direction: '低模风格化解谜留白', consistencyRules: ['扁平 Trilight 柔和明暗'] },
    renderingAndAssetIdiom: { renderingPath: 'URP 扁平着色无 Bloom', compositionStrategy: '极简几何剪影与大面积留白' },
    spatialOrLayoutArchitecture: [{ surfaceId: 'stage', composition: '悬浮几何孤岛', scaleAndConstraints: '四周留白' }],
  };
  const realisticBlock = formatVisualQaReviewBlock(visualEvidence, { engine: 'unity' }, realisticSpec);
  assert.match(realisticBlock, /写实都市霓虹雨夜/);
  assert.match(realisticBlock, /MSAA 4x/);
  assert.match(realisticBlock, /高密度十字街区/);
  assert.match(realisticBlock, /规格一致性核验/);

  const stylizedBlock = formatVisualQaReviewBlock(visualEvidence, { engine: 'unity' }, stylizedSpec);
  assert.match(stylizedBlock, /低模风格化解谜留白/);
  assert.match(stylizedBlock, /扁平 Trilight/);
  assert.match(stylizedBlock, /极简几何剪影/);
  assert.doesNotMatch(stylizedBlock, /MSAA 4x/);

  const plainBlock = formatVisualQaReviewBlock(visualEvidence, { engine: 'unity' }, null);
  assert.doesNotMatch(plainBlock, /规格一致性核验/);
});
