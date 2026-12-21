import test from 'node:test';
import assert from 'node:assert/strict';
import { workerExperience } from '../lib/agentic/workflow/worker-context.mjs';
import { inspectUnityExperienceSignals } from '../lib/agentic/workflow/unity-diagnostics.mjs';
import { buildUnityExperienceEvidence, releaseExperience } from '../lib/agentic/workflow/unity-experience-evidence.mjs';
import { resolveReviewSeats, REVIEW_SEATS, buildReviewSystemPrompt } from '../lib/agentic/prompts/review.mjs';
import { reviewCandidateAndTests } from '../lib/agentic/acceptance/review.mjs';
import { decideReview } from '../lib/agentic/review/decision.mjs';

const repositoryProfile={engine:'unity',productKind:'interactive_game',verificationCapabilities:{graphicsCapture:false}};
const experienceContract={criteria:[
  {id:'EXP-01',domain:'visual',outcome:'distinct towers and enemies',verification:['playmode']},
  {id:'EXP-02',domain:'hud',outcome:'clickable Chinese build bar',verification:['playmode_input']},
  {id:'EXP-03',domain:'camera',outcome:'stable chase camera',verification:['rendered_capture','human_playtest']},
]};
const candidateCommit='1234567890abcdef';
const checks={candidateCommit,experienceContract,
  testResult:{ok:true,commitSha:candidateCommit,stdout:['EditMode','PlayMode'].map(s=>'[unity-tests] '+s+' total=14 passed=14 failed=0 skipped=0').join('\n')},
  mcpVerification:{candidateCommit,ok:true,executed:3,passedCount:3}};
const whitebox=[
  {path:'Assets/GameView.cs',content:'var tower = GameObject.CreatePrimitive(PrimitiveType.Cube);\nvar enemy = GameObject.CreatePrimitive(PrimitiveType.Sphere);\nvar floor = GameObject.CreatePrimitive(PrimitiveType.Quad);'},
  {path:'Assets/Hud.cs',content:'void OnGUI(){ GUILayout.Label("FPS 60 | F1 Debug | R: Cycle | F5 Save"); if(Input.GetKeyDown(KeyCode.R)) Cycle(); }'},
];
const files=[
  {path:'Assets/Factory.cs',content:'var barrel = GameObject.CreatePrimitive(PrimitiveType.Cube); barrel.transform.SetParent(turret);'},
  {path:'Assets/Hud.cs',content:'Button build; build.onClick.AddListener(Build); text.text="点击建造";'},
];
const forbidden=/http\.test\.mjs|browser\.test\.mjs|\bCSP\b|Cookie|SQLite|restartApp/iu;

test('green Unity checks cannot clear a primitive-only world and hotkey debug HUD',()=>{
  const result=buildUnityExperienceEvidence({...checks,files:whitebox});
  assert.deepEqual(result.signals.map(s=>s.code),['whitebox_primitives_only','raw_debug_hud_without_interactive_ui']);
  assert.deepEqual(result.criteria.map(c=>c.status),['needs_attention','needs_attention','unverified']);
  assert.equal(result.overallStatus,'needs_attention');
  assert.equal(inspectUnityExperienceSignals([whitebox[1]]).length,0);

  // Also catches realistic whitebox renderer using SetParent + flat Material + English telemetry buttons when zh-CN UI is contracted.
  const realisticWhitebox=[
    {path:'Assets/Scripts/Unity/SceneRenderer.cs',content:'void Sync(){ EnsurePool(pool, rends, count, PrimitiveType.Cube, "B_"); go.transform.SetParent(root); var m = new Material(shader); }'},
    {path:'Assets/Scripts/Unity/HudView.cs',content:'void Build(){ CreateButton("Build (B)"); topText.text = "AEGIS | View: Mech | [F1-F4] Overlays [F5] Save"; }'},
  ];
  const zhResult=buildUnityExperienceEvidence({...checks,experienceContract:{...experienceContract,language:'zh-CN'},files:realisticWhitebox});
  assert.deepEqual(zhResult.signals.map(s=>s.code),['whitebox_primitives_only','raw_debug_hud_without_interactive_ui']);
});

test('composites, single meshes, prefabs and sprite games retain structural-only status',()=>{
  for (const art of ['new Mesh()','Instantiate(towerPrefab)','GetComponent<SpriteRenderer>()','new Material(shader)']) {
    const result=buildUnityExperienceEvidence({...checks,files:[{...whitebox[0],content:whitebox[0].content+'\n'+art},files[1]]});
    assert.deepEqual(result.signals,[]);
    assert.deepEqual(result.criteria.map(c=>c.status),['structural_pass','structural_pass','unverified']);
  }
  assert.deepEqual(inspectUnityExperienceSignals(files,experienceContract),[]);
});

test('bypass, failed suite, missing or stale receipts cannot demonstrate input coverage',()=>{
  const path='Assets/Tests/PlayMode/BuildTests.cs';
  for (const content of ['button.onClick.Invoke();','game.BuildTower();']) {
    assert.equal(inspectUnityExperienceSignals([{path,content}])[0].code,'direct_ui_invoke_bypass');
    assert.deepEqual(inspectUnityExperienceSignals([{path,content:'InputSystem.QueueStateEvent(mouse,state);'+content}]),[]);
  }
  const status=overrides=>buildUnityExperienceEvidence({...checks,files,...overrides}).criteria[0].status;
  assert.equal(status({candidateCommit:'other'}),'unverified');
  assert.equal(status({mcpVerification:null}),'unverified');
  assert.equal(status({testResult:{...checks.testResult,stdout:''}}),'unverified');
  assert.equal(status({mcpVerification:{...checks.mcpVerification,ok:false}}),'failed');
  assert.equal(status({testResult:{...checks.testResult,ok:false}}),'failed');
});

test('review seats preserve Web identity and isolate Unity panel and single prompts',()=>{
  assert.equal(resolveReviewSeats({engine:'web'}),REVIEW_SEATS);
  assert.match(buildReviewSystemPrompt(),/restartApp/u);
  const seats=resolveReviewSeats(repositoryProfile);
  assert.deepEqual(seats.map(s=>s.id),REVIEW_SEATS.map(s=>s.id));
  for (const seat of [...seats,null]) {
    const prompt=buildReviewSystemPrompt(seat,{repositoryProfile});
    assert.doesNotMatch(prompt,forbidden);
    assert.match(prompt,/PlayMode/u);
  }
});

test('worker only receives its own EXP criteria',()=>{
  const context=workerExperience({experienceContract},{tasks:[{id:'TASK-003',experienceIds:['EXP-01']}]});
  assert.deepEqual(context.experienceContract.criteria.map(c=>c.id),['EXP-01']);
  assert.deepEqual(workerExperience({experienceContract},{tasks:[{id:'TASK-004'}]}),{});
});

test('release reports structural checks and outstanding captures, rejects stale evidence',()=>{
  const experienceEvidence=buildUnityExperienceEvidence({...checks,files});
  const state={repositoryProfile,experienceEvidence,brownfield:{headCommitSha:candidateCommit}};
  const artifacts=[];
  const tracer={registerArtifact:a=>artifacts.push(a)};
  const summary=releaseExperience(state,tracer);
  assert.match(summary,/structural_pass EXP-01/u);
  assert.match(summary,/rendered_capture\/human_playtest/u);
  assert.equal(artifacts[0].content.candidateCommit,candidateCommit);
  state.brownfield.headCommitSha='different';
  assert.match(releaseExperience(state,tracer),/未验证/u);
  assert.equal(artifacts.length,1);
});

test('non-http platform failures have repository targets',()=>{
  const normalizedIssues=[];
  decideReview({normalizedIssues,attempt:1,executionResult:{allPassed:false},complete:true});
  assert.equal(normalizedIssues[0].target,'repository verification');
});

for (const parallelSeats of [false,true]) test('Unity review binds actual C# findings, parallel='+parallelSeats,async()=>{
  const messages=[];
  const experienceEvidence=buildUnityExperienceEvidence({...checks,files:whitebox});
  const llm={async chat(input){
    messages.push(input.messages);
    const report=!parallelSeats || input.purpose.includes('test_ux_adequacy');
    const issues=report ? whitebox.map(({path,content},i)=>({
      category:'code_defect',severity:'blocking',key:'missing_'+i,title:'体验不符合要求 '+i,detail:'缺少体验条款要求的表现和交互',
      target:path,evidence:{path,startLine:1,endLine:1,quote:content.split('\n')[0]},
    })) : [];
    return {receipt:{durationMs:1},content:JSON.stringify({verdict:report?'fail':'pass',summary:'审查体验',
      checklist:[{item:'体验',status:report?'fail':'pass',note:'核对源码'}],issues})};
  }};
  const result=await reviewCandidateAndTests({llm,repositoryProfile,parallelSeats,candidateCommit,experienceContract,experienceEvidence,
    candidateFiles:whitebox,requirements:'可点击建造、塔型可辨识',executionResult:{allPassed:true,repoTest:{ok:true}}});
  assert.equal(messages.length,parallelSeats?4:1);
  for (const m of messages) {
    assert.doesNotMatch(JSON.stringify(m),forbidden);
    assert.equal(JSON.parse(m[1].content).executionSummary.experienceEvidence.candidateCommit,candidateCommit);
  }
  assert.deepEqual(result.blockingCodeDefects.map(i=>i.target).sort(),whitebox.map(f=>f.path).sort());
  assert.ok(result.blockingCodeDefects.every(i=>i.evidenceStatus==='verified'));
});
