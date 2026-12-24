import test from 'node:test';
import assert from 'node:assert/strict';
import { createEvidenceManifest, normalizeEvidenceManifest, inferEvidenceLevel, EVIDENCE_LEVEL_RANK } from '../lib/agentic/experience/evidence-manifest.mjs';
import { evaluatePresentationScenarios } from '../lib/agentic/experience/scenario-evaluator.mjs';
import { analyzeRevisionImpact, createDecisionRecord, invalidateManifestEntries } from '../lib/agentic/experience/impact-analysis.mjs';
import { createExperienceRunner, resolveExperienceAdapter } from '../lib/agentic/experience/runner.mjs';
import { buildUnityExperienceEvidence } from '../lib/agentic/workflow/unity-experience-evidence.mjs';
import { queueFollowUpWave } from '../lib/agentic/workflow/follow-up-waves.mjs';
import { executeMilestoneWithAutoRepair, milestoneExperienceIssues } from '../lib/agentic/workflow/auto-milestone.mjs';
import { runReviewSeat } from '../lib/agentic/review/seats.mjs';

const required=['full_frame','composited_frame','motion_sequence','hud_visible','input_response'];
const spec=(requiredEvidence=required)=>({profile:'rich',scenarios:[{id:'play',milestone:'M1',experienceIds:['move'],requiredEvidence}]});
const shot={id:'frame',scenarioId:'play',experienceIds:['move'],surfaceIds:['hud'],verdict:'pass',
  captureSource:'visible_window_composited',frames:[1,2],hasHud:true,inputResponse:true};
const evaluate=(manifest,requiredEvidence)=>evaluatePresentationScenarios({presentationSpec:spec(requiredEvidence),manifest});
const manifest=createEvidenceManifest({candidateCommit:'abc',entries:[shot,{id:'other',scenarioId:'menu',captureSource:'unit_test',verdict:'pass'}]});

test('canonical levels, deterministic JSON round trip and recomputed summary',()=>{
  const sources=['compile','unity_playmode_test','offscreen_render_texture','visible_window_composited','human_review'];
  sources.forEach((captureSource,i)=>assert.equal(EVIDENCE_LEVEL_RANK[inferEvidenceLevel({captureSource})],i));
  assert.equal(inferEvidenceLevel({kind:'unit_test'}),'L1_PROGRAMMATIC');
  assert.equal(inferEvidenceLevel({type:'screenshot',composited:true}),'L3_COMPOSITED_INTERACTIVE');
  const data=createEvidenceManifest({entries:sources.map(captureSource=>({captureSource,verdict:'pass'}))});
  assert.deepEqual(normalizeEvidenceManifest(JSON.parse(JSON.stringify(data))),data);
  assert.deepEqual(data.summary,{total:5,passed:5,failed:0,inconclusive:0,invalidated:0,highestLevel:'L4_HUMAN_REVIEW',hasCompositedVisual:true});
});

for (const source of ['unit_test','unity_editmode_test','automation_test','offscreen_render_texture','offscreen_scene_capture','headless_render']) {
  test(source+' cannot impersonate interactive proof even with contradictory metadata',()=>{
    const result=evaluate([{...shot,captureSource:source,composited:true,evidenceLevel:'L3_COMPOSITED_INTERACTIVE'}]);
    assert.equal(result.ok,false);
    assert.deepEqual(result.blockingFailures[0].missingEvidence,required);
    const reason=source.includes('test')?'l1_cannot_substitute_l3':'offscreen_capture_not_composited';
    assert.ok(result.scenarioResults[0].reasons.includes(reason));
  });
}

test('separate frame, HUD, motion and input probes, scenario binding and overrides',()=>{
  assert.ok(evaluate(manifest).ok);
  assert.equal(evaluate([{...shot,artifacts:[{type:'screenshot',captureSource:'offscreen_render_texture'}]}]).ok,false);
  const single={...shot,frames:1,hasHud:false,inputResponse:false};
  assert.deepEqual(evaluate([single]).blockingFailures[0].missingEvidence,required.slice(2));
  assert.ok(evaluate([{...shot,scenarioId:'different'}]).blockingFailures[0].reasons.includes('missing_evidence_entry'));
  assert.equal(evaluate([{...shot,verdict:'fail'}]).scenarioResults[0].verdict,'fail');
  assert.equal(evaluatePresentationScenarios({presentationSpec:spec(['full_frame']),manifest:[single],
    requiredEvidenceOverrides:{play:['input_response']}}).ok,false);
  const stale=invalidateManifestEntries(manifest,['frame']);
  assert.equal(stale.summary.hasCompositedVisual,false);
  assert.ok(evaluate(stale).blockingFailures[0].reasons.includes('evidence_invalidated'));
  assert.ok(evaluate([...stale.entries,{...shot,id:'new'}]).ok);
});

test('programmatic proof satisfies only relevant nonvisual requirements',()=>{
  const rows=['unit_test','interaction_log','dom_snapshot','state_assertion'].map(type=>({scenarioId:'play',type,verdict:'pass'}));
  assert.ok(evaluate(rows,rows.map(r=>r.type)).ok);
  assert.equal(evaluate(rows,['unknown']).ok,false);
  assert.ok(evaluate([{...shot,captureSource:'offscreen_render_texture'}],['screenshot']).ok);
});

const decisions=[createDecisionRecord({decisionId:'lock',producerTaskId:'base',consumerTaskIds:['camera'],
  surfaceIds:['hud'],experienceIds:['move'],milestone:'M1',contractVersion:1,summary:'cursor lock'})];
const tasks=[{id:'camera',owner:'A'},{id:'aim',dependsOn:['camera'],scenarioIds:['target']},{id:'other'}];

test('revision follows dependencies, isolates unrelated entries and preserves the input',()=>{
  for (const change of [{revisedDecisionIds:['lock']},{revisedTaskIds:['base']},{revisedExperienceIds:['move']},{revisedSurfaceIds:['hud']}]) {
    const impact=analyzeRevisionImpact({decisions,tasks,manifest,...change});
    assert.deepEqual(impact.impactedDecisionIds,['lock']);
    assert.ok(impact.reasonsByTask.aim.includes('task:camera'));
    assert.ok(!impact.affectedTaskIds.includes('other'));
    assert.deepEqual(impact.invalidatedEvidenceIds,['frame']);
    assert.deepEqual(impact.invalidatedScenarioIds,['play']);
    assert.match(impact.updatedManifest.entries[0].invalidationReason,/surface:hud/);
    assert.equal(evaluate(impact.updatedManifest).ok,false);
    assert.equal(manifest.entries[0].verdict,'pass');
  }
});

for (const adapter of ['playwright','desktop','unity','unreal']) {
  test(adapter+' session lifecycle and guaranteed cleanup',async()=>{
    const runner=createExperienceRunner({adapter,presentationSpec:spec()});
    const calls=[];
    const session=resolveExperienceAdapter(adapter).createSession();
    const options={launch(){calls.push('launch');return session;},execute(s){assert.equal(s,session);calls.push('execute');return 42;},
      capture(s,result){calls.push('capture');assert.equal(result,42);return [{...shot,captureSource:s.capabilities.defaultCaptureSource}];},
      dispose(s){assert.equal(s,session);calls.push('dispose');}};
    const out=await runner.run(options);
    assert.deepEqual(calls,['launch','execute','capture','dispose']);
    assert.ok(out.ok);
    assert.equal(out.manifest.adapterId,adapter);
    assert.equal(out.reviewPacket.scenarios.passed,1);
    calls.length=0;
    const failed=await runner.run({...options,async execute(){throw Error('probe');}});
    assert.deepEqual(calls,['launch','dispose']);
    assert.equal(failed.ok,false);
    assert.equal(failed.errors[0].stage,'execute');
    calls.length=0;
    const startup=await runner.run({...options,launch(){throw Error('launch');}});
    assert.equal(startup.ok,false);
    assert.deepEqual(calls,[]);
  });
}

test('adapter defaults and raw capture preserve provenance and execution identity',async()=>{
  const out=await createExperienceRunner().run({adapter:'web',executionId:'run',buildHash:'build',contractHash:'contract',
    spec:{presentationSpec:spec(['full_frame'])},rawEvidence:{type:'screenshot',scenarioId:'play',ok:true}});
  assert.ok(out.ok);
  assert.equal(out.manifest.entries[0].captureSource,'browser_composited');
  assert.equal(out.manifest.executionId,'run');
  assert.equal(out.manifest.contractHash,'contract');
  assert.throws(()=>resolveExperienceAdapter('missing'));
});

test('Unity checks stay structural and only a matching Windows receipt provides a composited shot',()=>{
  const input={candidateCommit:'abc',testResult:{commitSha:'abc',ok:true,stdout:'[unity-tests] EditMode total=1 passed=1 failed=0 skipped=0'},
    windowsPlayer:{commit:'abc',smoke:'window-rendered',dir:'build',exeSha256:'exe',frameSha256:'frame'}};
  const result=buildUnityExperienceEvidence(input);
  assert.equal(result.checks.editMode,true);
  assert.equal(result.overallStatus,'unverified');
  assert.equal(result.evidenceLevel,'L3_COMPOSITED_INTERACTIVE');
  assert.equal(result.evidenceManifest.entries.at(-1).artifacts[0].sha256,'frame');
  const stale=buildUnityExperienceEvidence({...input,windowsPlayer:{...input.windowsPlayer,commit:'old'}});
  assert.equal(stale.evidenceLevel,'L1_PROGRAMMATIC');
  assert.equal(stale.evidenceManifest.summary.hasCompositedVisual,false);
});

test('follow-up plan carries revision impact and replaces stale state evidence',()=>{
  const ctx={graph:{},run:{dispatchPolicy:'supervisor-v1'},state:{decisions,evidenceManifest:manifest,taskPlan:{tasks},
    brownfield:{headCommitSha:'abc',worktreePath:process.cwd()}}};
  const card={owner:'A',title:'camera',description:'fix camera',writePaths:['camera.mjs'],acceptance:['cursor locked']};
  const wave=queueFollowUpWave(ctx,{followUpTasks:[card],reason:'repair',revisedDecisionIds:['lock']},'repair');
  assert.deepEqual(wave.impact.affectedTaskIds,['camera','aim']);
  assert.deepEqual(wave.impact.invalidatedScenarioIds,['play']);
  assert.equal(evaluate(ctx.state.evidenceManifest).ok,false);
});

async function prompt(extra) {
  let request;
  const report={passed:1,failed:0,cases:[],failures:[],repairNotes:[]};
  await runReviewSeat({...extra,seat:null,requirements:'inspect',attempt:1,candidateCommit:'abc',sourceHash:'hash',
    candidateFiles:[{path:'src/app.mjs',content:'export const x=1;'}],httpTestCode:'',browserTestCode:'',
    reviewScope:{mode:'full',changes:[]},executionResult:{allPassed:true,http:report,browserSuite:report},
    resolvedStaticAudit:{passed:true,metrics:{totalSloc:1},lint:{status:'completed',findings:[]}},
    previousIssues:[],bugTracker:[],receipts:[],knowledge:null,llm:{async chat({messages}) {
      request=JSON.stringify(messages);
      return {content:JSON.stringify({verdict:'pass',summary:'Reviewed',issues:[]})};
    }}});
  return request;
}

test('actual seat prompt is additive and includes asset fidelity, modes and invalidation',async()=>{
  assert.doesNotMatch(await prompt({}),/PresentationReview/);
  const body=await prompt({presentationSpec:{...spec(),interactionModel:{initialMode:'locked'},
    renderingAndAssetIdiom:{assets:[{id:'hero',preserve:['rig']}] }},evidenceManifest:invalidateManifestEntries(manifest,['frame'])});
  for (const value of ['PresentationReview','locked','preserve','rig','visible_window_composited','evidence_invalidated']) assert.ok(body.includes(value),value);
});

test('milestone gate rejects stale success and L1 substitution, scopes later failures',async()=>{
  const milestone={index:1,id:'M1',tasks:[{id:'T1'}]};
  const options={milestone,presentationSpec:spec(),experienceEvaluation:evaluate(manifest)};
  assert.deepEqual(milestoneExperienceIssues({...options,evidenceManifest:manifest}),[]);
  assert.match(milestoneExperienceIssues({...options,evidenceManifest:[{...shot,captureSource:'unit_test'}]}).join(),/l1_cannot_substitute_l3/);
  assert.deepEqual(milestoneExperienceIssues({milestone,experienceEvaluation:{ok:false,blockingFailures:[{milestone:'M2',verdict:'fail'}]}}),[]);
  const out=await executeMilestoneWithAutoRepair({...options,total:1,ctx:{state:{}},integrationWt:{worktreePath:process.cwd()},
    evidenceManifest:invalidateManifestEntries(manifest,['frame']),runPass:async()=>({ok:true,headCommitSha:'abc'})});
  assert.equal(out.res.ok,false);
  assert.equal(out.summaryRow.ok,false);
  assert.match(out.summaryRow.blockingIssues.join(),/evidence_invalidated/);
});
