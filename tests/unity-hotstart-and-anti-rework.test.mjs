import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {evaluateRuntimeProof, mergePlatformWindowsProof, buildOneShotRuntimeProofFeedback} from '../lib/agentic/workflow/runtime-proof.mjs';
import {classifyFailureAttribution} from '../lib/agentic/workflow/supervisor-recovery.mjs';
import {evaluateReworkCircuitBreaker} from '../lib/agentic/workflow/topology-router.mjs';
import {captureVerificationEnvironment, createVerificationEvidenceBundle, canReuseVerificationBundle,
  runtimeEvidence} from '../lib/agentic/workflow/brownfield-verification.mjs';
import {executeBrownfieldNode, precheckCoding, execApiTestNode, prepareVisualQaReviewEvidence} from '../lib/agentic/workflow/brownfield-nodes.mjs';
import {collectVisualQaEvidence,visualFingerprints} from '../lib/agentic/workflow/visual-qa-loop.mjs';
import {generatePmTaskPlan,normalizeSpec} from '../lib/agentic/planning.mjs';
import {runDeterministicDesignGuards} from '../lib/agentic/design-guards.mjs';
import {computeUnityLibrarySeedKey,seedUnityLibrary,saveUnityLibrarySeed} from '../lib/runtime/unity-library-cache.mjs';
import {createUnityHotRunner} from '../lib/runtime/unity-hot-runner.mjs';
import {prepareDelivery} from '../lib/agentic/workflow/windows-delivery.mjs';

function workspace(t) {
  const root=mkdtempSync(path.join(os.tmpdir(),'tf-hot-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(path.join(root,'visual-qa'));
  return root;
}

const candidateCommit='a'.repeat(40), executionId='exec-1';
const policy={required:true,runtime:'unity',target:'windows',requirePlayerExperience:true,
  requiredFlowIds:['EXP-01'],report:'visual-qa/runtime-proof.json'};
const binding={candidateCommit,executionId};
const proof={schemaVersion:1,runtime:'unity',target:'windows',commitSha:candidateCommit,executionId,
  flows:[{id:'EXP-01',ok:true,after:1}],playerExperience:{pawnVisible:true,cameraTurnVerified:true,
    hudCrisp:true,playerShotPath:'visual-qa/play.png'},ok:false,blockingIssues:['missing launch.json']};
const receipt={commitSha:candidateCommit,executionId,buildOk:true,bootOk:true,pid:23,launchId:'launch',windowShotPath:'first-frame.png'};
const options={...binding,policy,stage:'candidate'};

test('Unity template gives graphics to PlayMode only and passes the verification environment',()=>{
  const source=readFileSync(new URL('../lib/runtime/templates/run-unity-tests.mjs',import.meta.url),'utf8');
  assert.equal(source.match(/-nographics/gu).length,1);
  assert.match(source,/platform==='EditMode'\?\['-nographics'\]:\[\]/u);
  assert.match(source,/env:process\.env/u);
  assert.match(source,/run\('EditMode'\);\s*run\('PlayMode'\)/u);
  const host=readFileSync(new URL('../lib/agentic/brownfield.mjs',import.meta.url),'utf8');
  for (const name of ['TASKFLOW_CANDIDATE_COMMIT','TASKFLOW_EXECUTION_ID'])
    assert.ok(host.split(name).length>=3);
});

test('candidate requires PlayMode evidence and exact binding while delivery requires verified launch',t=>{
  const workspacePath=workspace(t);
  const opts={...options,workspacePath};
  assert.equal(evaluateRuntimeProof(proof,opts).ok,false);
  writeFileSync(path.join(workspacePath,proof.playerExperience.playerShotPath),'frame');
  const evaluated=evaluateRuntimeProof(proof,opts);
  assert.equal(evaluated.ok,true);
  assert.equal(evaluated.pendingWindowsDelivery,true);
  for (const patch of [{executionId:undefined},{commitSha:'old'},{flows:[]},{blockingIssues:['failed input']},
    {playerExperience:{...proof.playerExperience,playerShotPath:'../outside.png'}}])
    assert.equal(evaluateRuntimeProof({...proof,...patch},opts).ok,false);
  const merged=mergePlatformWindowsProof(proof,receipt,binding);
  for (const stage of ['delivery',undefined]) {
    assert.equal(evaluateRuntimeProof(proof,{...opts,stage}).ok,false);
    assert.equal(evaluateRuntimeProof(merged,{...opts,stage}).ok,true);
    for (const patch of [{ok:false},{blockingIssues:undefined},{buildOk:false},{bootOk:false}])
      assert.equal(evaluateRuntimeProof({...merged,...patch},{...opts,stage}).ok,false);
  }
  for (const bad of [null,{...receipt,commitSha:'old'},{...receipt,executionId:'old'},{...receipt,bootOk:false},{...receipt,buildOk:false}])
    assert.equal(mergePlatformWindowsProof(proof,bad,binding),proof);
  const failed=mergePlatformWindowsProof({...proof,blockingIssues:['missing executionId','broken HUD']},receipt,binding);
  assert.deepEqual(failed.blockingIssues,['broken HUD']);
  assert.equal(failed.ok,false);
  const zhPending={...proof,buildOk:false,bootOk:false,ok:false,blockingIssues:['缺少成功的 Windows x64 构建','缺少本次构建的冷启动证据']};
  assert.equal(evaluateRuntimeProof(zhPending,opts).ok,true);
  assert.equal(evaluateRuntimeProof(mergePlatformWindowsProof(zhPending,receipt,binding),{...opts,stage:'delivery'}).ok,true);
  assert.equal(proof.ok,false);
});

test('coding precheck reports every missing field, path and flow together',async t=>{
  const worktreePath=workspace(t);
  const gaps=buildOneShotRuntimeProofFeedback(evaluateRuntimeProof({},options),policy);
  for (const field of ['schemaVersion','runtime','target','commitSha','executionId','EXP-01','flows',
    'pawnVisible','cameraTurnVerified','hudCrisp','playerShotPath',policy.report]) assert.ok(gaps.includes(field),field);
  const bf={worktreePath,headCommitSha:candidateCommit,testResult:{actualExecuted:true,ok:true,executionId}};
  const ctx={state:{runtimeProofPolicy:policy,unityBootstrap:true},requirements:'交付 Windows x64 Player',
    run:{},tracer:{registerArtifact(){}}};
  await assert.rejects(precheckCoding(ctx,bf),/runtime-proof[\s\S]*EXP-01/u);
  assert.equal(bf.ok,false);
  assert.equal(bf.requiresWindowsProof,true);
  writeFileSync(path.join(worktreePath,policy.report),JSON.stringify(proof));
  writeFileSync(path.join(worktreePath,proof.playerExperience.playerShotPath),'image');
  assert.equal(runtimeEvidence(ctx.run,bf,null,bf.testResult,true).ok,true);
  assert.equal(runtimeEvidence(ctx.run,bf,null,bf.testResult).ok,false);
  bf.windowsReceipt=receipt;
  assert.equal(runtimeEvidence(ctx.run,bf,null,bf.testResult).ok,true);
});

test('director and diagnosis cannot override repeated hardware or candidate failures',()=>{
  for (const errorMessage of ['scripts/run-unity-tests.mjs','-nographics','no graphics device',
    'missing TASKFLOW_EXECUTION_ID','circular build before delivery']) {
    const attribution=classifyFailureAttribution({errorMessage});
    assert.equal(attribution,'platform_harness_gap');
    assert.equal(evaluateReworkCircuitBreaker({sameFailureCount:2,attribution,directorDecided:true,
      recovery:{action:'diagnose'}}).action,'escalate_harness_gap');
  }
  const attribution=classifyFailureAttribution({errorMessage:'NullReferenceException in Player.cs'});
  assert.equal(attribution,'candidate_code_defect');
  assert.equal(classifyFailureAttribution({errorMessage:'command=node scripts/run-unity-tests.mjs\n[unity-tests] PlayMode total=2 passed=1 failed=1\n- FAIL Demo.Test: Expected Locked'}),'candidate_code_defect');
  for (const [sameFailureCount,candidateCommitUnchanged,expected] of [[1,true,false],[2,false,false],[2,true,true],[3,false,true]]) {
    const result=evaluateReworkCircuitBreaker({sameFailureCount,attribution,candidateCommitUnchanged,directorDecided:true});
    assert.equal(result.shouldBreak,expected);
    assert.equal(result.action,expected?'circuit_break_repeated_failure':'continue');
  }
});

test('bundle snapshots all identity fields, rejects mismatches and preserves review freshness',async t=>{
  const worktreePath=workspace(t);
  const save=name=>writeFileSync(path.join(worktreePath,'visual-qa',name),'test frame');
  save('old.png');
  const visualBaseline={head:candidateCommit,files:await visualFingerprints(worktreePath)};
  save('new.png');
  const {screenshots}=await collectVisualQaEvidence(worktreePath,{baseline:visualBaseline.files});
  const context={...binding,sourceHash:'tree',commandFingerprint:'command'};
  const bundle=createVerificationEvidenceBundle({...context,visualBaseline,capturedScreenshots:screenshots,
    runtimeProof:{ok:true},testResult:{executionId},passed:true});
  visualBaseline.files.length=0;
  assert.equal(bundle.visualBaseline.files.length,1);
  assert.equal(canReuseVerificationBundle(bundle,context),true);
  for (const key of Object.keys(context)) assert.equal(canReuseVerificationBundle(bundle,{...context,[key]:'wrong'}),false);
  for (const patch of [{passed:false},{runtimeProofOk:false},{runtimeProof:{ok:false}}])
    assert.equal(canReuseVerificationBundle({...bundle,...patch},context),false);
  assert.equal(canReuseVerificationBundle(bundle,{...context,forceFreshRun:true}),false);
  const state={visualBaseline:bundle.visualBaseline};
  const bf={worktreePath,headCommitSha:candidateCommit,verificationBundle:bundle};
  await prepareVisualQaReviewEvidence({state},bf);
  assert.equal(state.visualQa.candidateCommit,candidateCommit);
  assert.deepEqual(state.visualQa.screenshots.map(s=>s.path),['visual-qa/new.png']);
  writeFileSync(path.join(worktreePath,'visual-qa/new.png'),'changed');
  await prepareVisualQaReviewEvidence({state},bf);
  assert.equal(state.visualQa.candidateCommit,null);
});

test('coding to api_test reuses the pre-run baseline and never calls verifier twice',async t=>{
  const worktreePath=workspace(t);
  const command='node verify.mjs',treeSha='b'.repeat(40);
  const visualBaseline={head:candidateCommit,files:['previous.png@1:hash']};
  const testResult={ok:true,exitCode:0,actualExecuted:true,command,commitSha:candidateCommit,treeSha,
    environment:captureVerificationEnvironment(worktreePath),executionId,visualBaseline};
  const bf={headCommitSha:candidateCommit,worktreePath,testResult};
  const state={brownfield:bf};
  const ctx={state,run:{id:'run'},graph:{},ac:new AbortController(),tracer:{registerArtifact(){},finishNode(){}},
    inspectWorktree:()=>({exists:true,isGitRepo:true,worktreePath,dirty:false,headCommitSha:candidateCommit,treeSha,expectedCommand:command}),
    runRepoVerify:()=>assert.fail('unexpected second run')};
  await precheckCoding(ctx,bf);
  await execApiTestNode(ctx);
  assert.deepEqual(state.visualBaseline,visualBaseline);
  assert.equal(bf.testResult.executionId,executionId);
});

test('fast meeting records actual source without any debate and keeps repository planning and guards',async()=>{
  const artifacts=[];
  let trace;
  const ctx={run:{workflowTemplate:'fast',requirePrdApproval:false},state:{},graph:{nodes:[{id:'meeting'}]},
    requirements:'Unity 3D game\n\nEXP-01: Player can move\n\n保留 EXP-01..EXP-06 与 commitSha 字段。',receipts:[],resolveLlm:()=>assert.fail('debate'),
    tracer:{registerArtifact:a=>artifacts.push(a),finishNode:(id,value)=>{trace=value;}}};
  await executeBrownfieldNode('meeting',{},ctx);
  const meeting=ctx.state.meeting;
  assert.ok(meeting.skippedDiscussion && meeting.prd.inScope.length && meeting.prd.experienceContract);
  assert.deepEqual(meeting.prd.experienceContract.criteria.map(c => ({ id: c.id, outcome: c.outcome })), [
    { id: 'EXP-01', outcome: 'Player can move' },
  ]);
  assert.equal(meeting.sourceHash,meeting.baseline.sourceHash);
  assert.equal(trace.meetingAudit.skippedDiscussion,true);
  assert.deepEqual(trace.meetingAudit.consensusVotes,[]);
  assert.equal(trace.handoffToNext.toNode,'spec');
  assert.ok(artifacts.some(a=>a.name==='prd.md'));
  const {spec}=normalizeSpec({title:'game',requirements:[{title:'move'}],
    presentationSpec:{profile:'rich',surfaces:[{id:'game'}],scenarios:[{id:'play',milestone:'M1'}]}});
  assert.equal(spec.presentationSpec.profile,'rich');
  const raw={planningStrategy:'vertical_first',milestones:[{id:'M1',leadTaskId:'TASK-001'}],
    tasks:[{id:'TASK-001',title:'move',writePaths:['Assets/Move.cs'],milestone:'M1',scenarioIds:['play']}]};
  const plan=await generatePmTaskPlan({workflowTemplate:'fast',spec,requirements:'game',repository:{existingPaths:[]},
    llm:{chat:async()=>({content:JSON.stringify(raw)})}});
  assert.equal(plan.planningStrategy,'vertical_first');
  assert.equal(plan.tasks[0].milestone,'M1');
  const guards=runDeterministicDesignGuards({spec:{},taskPlan:plan,presentationProfile:'rich'});
  assert.ok(guards.blockingFindings.some(f=>f.id==='DR-P01'));
});

test('clean Library generations exclude temporary entries, respect dry run and never overwrite live state',async t=>{
  const root=workspace(t);
  const config={unityVersion:'6.1',externalAssetsHash:'assets',packagesLockHash:'lock'};
  const seedKey=computeUnityLibrarySeedKey(config);
  for (const key of Object.keys(config)) assert.notEqual(computeUnityLibrarySeedKey({...config,[key]:'changed'}),seedKey);
  const source=path.join(root,'src'),cacheRoot=path.join(root,'cache');
  const shader=path.join(source,'Library','ShaderCache');
  mkdirSync(path.join(shader,'Temp'),{recursive:true});
  mkdirSync(path.join(source,'Library','Bee'),{recursive:true});
  writeFileSync(path.join(source,'Library','Bee','1900b0aE.dag'),'abs-path');
  for (const key of ['data','UnityLockfile','EditorInstance.json','Temp/bad','x.lock']) writeFileSync(path.join(shader,key),'x');
  const options={projectPath:source,cacheRoot,seedKey};
  await saveUnityLibrarySeed({...options,dryRun:true});
  assert.equal(existsSync(cacheRoot),false);
  await saveUnityLibrarySeed(options);
  writeFileSync(path.join(shader,'data'),'new');
  await saveUnityLibrarySeed(options);
  const projectPath=path.join(root,'new');
  assert.equal(await seedUnityLibrary({...options,projectPath}),true);
  const target=path.join(projectPath,'Library','ShaderCache');
  assert.equal(readFileSync(path.join(target,'data'),'utf8'),'new');
  for (const name of ['UnityLockfile','EditorInstance.json','Temp','x.lock']) assert.ok(!existsSync(path.join(target,name)));
  assert.ok(!existsSync(path.join(projectPath,'Library','Bee')));
  assert.equal(await seedUnityLibrary({...options,projectPath}),false);
  await assert.rejects(seedUnityLibrary({...options,seedKey:'../escape'}));
});

test('hot bridge releases on idle, transport failure, repeated disposal and before Windows build',async t=>{
  const projectPath=workspace(t),events=[];
  let broken=false;
  const fetchImpl=async url=>{
    const endpoint=new URL(url).pathname;
    events.push(endpoint);
    if (broken && endpoint==='/run') throw Error('offline');
    return {ok:true,json:async()=>({ok:true,projectPath})};
  };
  const execCommand=async({action})=>({action,ok:true});
  const cold=createUnityHotRunner({projectPath,execCommand});
  assert.deepEqual(await cold.ensureWarm(),{mode:'batchmode_fallback',warm:false});
  assert.equal((await cold.runIncremental({action:'editmode'})).action,'editmode');
  const runner=createUnityHotRunner({projectPath,bridgeEnabled:true,fetchImpl,execCommand,idleTimeoutMs:20});
  assert.equal((await runner.runIncremental({action:'playmode'})).mode,'bridge');
  await delay(70);
  await runner.dispose();
  assert.deepEqual(events,['/health','/run','/shutdown']);
  broken=true;
  assert.equal((await runner.runIncremental({action:'refresh'})).mode,'batchmode_fallback');
  assert.equal(events.at(-1),'/shutdown');
  await runner.ensureWarm();
  const ctx={unityHotRunner:runner,store:{directory:projectPath},state:{unityBootstrap:true,brownfield:{headCommitSha:candidateCommit}},
    requirements:'交付 Windows x64 Player',ac:new AbortController()};
  await assert.rejects(prepareDelivery(ctx,async()=>{events.push('build');throw Error('cold build');}),/cold build/u);
  assert.deepEqual(events.slice(-2),['/shutdown','build']);
});

test('runtime-proof rejects non-upright character posture and accepts upright posture', () => {
  const policy = {
    required: true,
    runtime: 'unity',
    target: 'StandaloneWindows64',
    requirePlayerExperience: true,
    requireUprightCharacter: true,
    requiredFlowIds: ['EXP-01'],
  };
  const lyingProof = {
    schemaVersion: 1,
    runtime: 'unity',
    target: 'StandaloneWindows64',
    commitSha: 'abc1234',
    executionId: 'exec-1',
    playerExperience: {
      pawnVisible: true,
      characterUprightVerified: false,
      cameraTurnVerified: true,
      hudCrisp: true,
      playerShotPath: 'visual-qa/shot_player_pie.png',
    },
    flows: [{ id: 'EXP-01', ok: true, evidence: 'moved' }],
  };
  const failed = evaluateRuntimeProof(lyingProof, { policy, candidateCommit: 'abc1234', executionId: 'exec-1', stage: 'candidate' });
  assert.equal(failed.ok, false);
  assert.ok(failed.blockers.some(b => /直立姿态|characterUprightVerified/u.test(b)));

  const uprightProof = {
    ...lyingProof,
    playerExperience: { ...lyingProof.playerExperience, characterUprightVerified: true },
  };
  const passed = evaluateRuntimeProof(uprightProof, { policy, candidateCommit: 'abc1234', executionId: 'exec-1', stage: 'candidate' });
  assert.equal(passed.ok, true);
});
