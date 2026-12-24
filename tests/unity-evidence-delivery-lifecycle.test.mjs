import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {windowsFault} from '../lib/runtime/unity-windows.mjs';
import {publishVisualQa} from '../lib/runtime/visual-publisher.mjs';
import {normalizeProjectManifest} from '../lib/runtime/project-manifest.mjs';
import {resolveAutoReworkPlan} from '../lib/agentic/workflow/brownfield-runner.mjs';
import {executeBrownfieldNode} from '../lib/agentic/workflow/brownfield-nodes.mjs';
import {resolveRuntimeProofPolicy,evaluateRuntimeProof} from '../lib/agentic/workflow/runtime-proof.mjs';
import {windowsStage,canReuseVerificationBundle,verificationBundleMismatch} from '../lib/agentic/workflow/brownfield-verification.mjs';
import {prepareDelivery} from '../lib/agentic/workflow/windows-delivery.mjs';
import {buildUnityExperienceEvidence} from '../lib/agentic/workflow/unity-experience-evidence.mjs';

const binding={candidateCommit:'abc',executionId:'run'};
const policy={required:true,runtime:'unity',target:'windows',requiredFlowIds:['move']};
const proof={schemaVersion:1,runtime:'unity',target:'windows',commitSha:'abc',executionId:'run',
  flows:[{id:'move',after:1,ok:true}],blockingIssues:[],ok:true};
const deliveryStrategy='unity_platform_windows';
function temp(t) {
  const root=mkdtempSync(join(tmpdir(),'tf-delivery-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

test('REG-15 pending Windows receipt allowed only for candidate',()=>{
  const evaluate=candidate=>evaluateRuntimeProof(proof,{policy,...binding,stage:windowsStage({deliveryStrategy},candidate)});
  assert.equal(evaluate(true).ok,true);
  assert.equal(evaluate(false).ok,false);
});
test('REG-16 platform failures never dispatch coding',async()=>{
  for (const [code,owner] of [['unity_editor_missing','host'],['player_capture_unavailable','harness'],['archive_failed','platform']]) {
    const error=windowsFault(Error('compile'),code);
    assert.equal(error.faultOwner,owner);
    const ctx={state:{brownfield:{worktreePath:'repo'}},run:{},ac:new AbortController()};
    assert.equal(await resolveAutoReworkPlan(ctx,'api_test',[['coding','api_test']],error,{},{postCoding:2}),null);
  }
});
test('REG-17 preserve nested visual path',async t=>{
  const root=temp(t),target=temp(t);
  mkdirSync(join(root,'visual-qa/player'),{recursive:true});
  writeFileSync(join(root,'visual-qa/player/shot.png'),'shot');
  await publishVisualQa(root,target);
  assert.equal(readFileSync(join(target,'visual-qa/player/shot.png'),'utf8'),'shot');
});
test('REG-18 reject wrong execution and malformed legacy bundles',()=>{
  const current={...binding,sourceHash:'tree',commandFingerprint:'cmd'};
  const bundle={...current,passed:true,runtimeProofOk:true,runtimeProof:{ok:true},testResult:{executionId:'run'},
    visualBaseline:{head:'abc',files:[]},capturedScreenshots:[]};
  assert.ok(canReuseVerificationBundle(bundle,current));
  const stale={...current,executionId:'other'};
  assert.equal(evaluateRuntimeProof(proof,{policy,...stale,stage:'candidate'}).ok,false);
  assert.equal(canReuseVerificationBundle(bundle,stale),false);
  assert.equal(verificationBundleMismatch({...bundle,visualBaseline:{}},current),'visual_baseline_mismatch');
  assert.equal(verificationBundleMismatch({...bundle,capturedScreenshots:{}},current),'invalid_screenshots');
});
test('REG-19 native projects skip forced browser stage before opening workspace',async()=>{
  for (const engine of ['unity','unreal']) {
    const ctx={state:{repositoryProfile:{engine}},tracer:{finishNode:(_,result)=>result}};
    assert.equal((await executeBrownfieldNode('e2e_test',{},ctx)).status,'skipped');
  }
});
test('REG-20 verify launch then reject changed archive and missing first frame',async t=>{
  const directory=temp(t),dir=join(directory,'unity-deliveries','build');
  mkdirSync(join(dir,'Windows'),{recursive:true});
  const save=file=>{
    writeFileSync(join(dir,file),file);
    return createHash('sha256').update(file).digest('hex');
  };
  const receipt={commit:'abc',executionId:'run',dir,smoke:'window-rendered',pid:123,
    archiveSha256:save('Windows.zip'),frameSha256:save('first-frame.png'),exeSha256:save('Windows/Game.exe')};
  const brownfield={headCommitSha:'abc',testResult:{executionId:'run'},requiresWindowsProof:true};
  const ctx={state:{deliveryStrategy,brownfield},store:{directory},run:{},tracer:{registerArtifact(){}},ac:new AbortController()};
  await prepareDelivery(ctx,async()=>receipt);
  const evidence=buildUnityExperienceEvidence({...binding,windowsPlayer:ctx.state.windowsPlayer});
  assert.equal(evidence.checks.playMode,null);
  assert.ok(evidence.evidenceManifest.entries.some(e=>e.captureSource==='visible_window_composited'));
  writeFileSync(join(dir,'Windows.zip'),'changed');
  await assert.rejects(executeBrownfieldNode('release',{},ctx),{category:'archive_failed'});
  save('Windows.zip');
  rmSync(join(dir,'first-frame.png'));
  await assert.rejects(executeBrownfieldNode('release',{},ctx),{category:'delivery_receipt_missing'});
});

test('nullable policy, upright flag and composited capture alias',()=>{
  assert.equal(resolveRuntimeProofPolicy({manifest:{runtimeProof:null}}).required,false);
  const resolve=requireUprightCharacter=>resolveRuntimeProofPolicy({manifest:normalizeProjectManifest({
    runtimeProof:{...policy,requireUprightCharacter,requireCompositedFrame:true}})});
  const strict=resolve(true);
  assert.notEqual(strict.policyFingerprint,resolve(false).policyFingerprint);
  const playerExperience={captureSource:'visible_window_composited'};
  const evaluate=()=>evaluateRuntimeProof({...proof,playerExperience},{...binding,policy:strict,stage:'candidate'});
  assert.equal(evaluate().ok,false);
  playerExperience.characterUprightVerified=true;
  assert.equal(evaluate().ok,true);
});
