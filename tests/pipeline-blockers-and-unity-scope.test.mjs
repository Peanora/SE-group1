import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeRepositoryPath } from '../lib/agentic/planning.mjs';
import { normalizeDesignReviewOutput, reviewTestPlanCoverage } from '../lib/agentic/design-review.mjs';
import { buildDesignReviewMessages } from '../lib/agentic/prompts/design-review.mjs';
import { requestedSources, snapshotReworkPlan, resolveDesignReviewReworkTarget } from '../lib/agentic/workflow/brownfield-runner.mjs';
import { designSnapshot, execApiTestNode, precheckCoding } from '../lib/agentic/workflow/brownfield-nodes.mjs';
import { verificationEvidencePaths } from '../lib/agentic/workflow/referenced-evidence.mjs';
import { designEvidenceKey } from '../lib/agentic/workflow/supervisor-recovery.mjs';
import { deriveUnityWriteScope, assignParentDirMetaOwners, workerWriteScope } from '../lib/agentic/workflow/unity-write-scope.mjs';
import { milestoneExperienceIssues, milestoneOptions } from '../lib/agentic/workflow/auto-milestone.mjs';
import { resolveUnityDeliveryStrategy, requested } from '../lib/agentic/workflow/windows-delivery.mjs';
import { windowsStage } from '../lib/agentic/workflow/brownfield-verification.mjs';
import { formatRuntimeProofContract, evaluateRuntimeProof, mergePlatformWindowsProof } from '../lib/agentic/workflow/runtime-proof.mjs';

const enabled = new Set(['design_review','spec','planning']);
const script = 'scripts/run-unity-tests.mjs';
const request = {code:'snapshot_required',target:script};
function context() {
  return {graph:{sourceCommit:'abc'},state:{designReview:{blockingFindings:[request,{target:'planning'}]}},ac:new AbortController()};
}
const retry = ctx=>snapshotReworkPlan(ctx,'design_review',enabled,{preCoding:0},{preCoding:2});

test('T01 mixed findings read the pinned Git version before planning',async()=>{
  const ctx = context();
  const plan = retry(ctx);
  assert.equal(plan.targetNodeId,'design_review');
  ctx.requestedSources = plan.requestedSources;
  const snapshot = await designSnapshot(ctx,async ({commit,include})=>{
    assert.equal(commit,'abc');
    assert.ok(include(script));
    assert.equal(include('.env'),false);
    return new Map([[script,Buffer.from('run tests')]]);
  });
  assert.equal(JSON.parse(snapshot).files[0].content,'run tests');
  assert.deepEqual(requestedSources({blockingFindings:[{target:'planning',detail:'缺少只读源码 scripts/test.js'}]}),['scripts/test.js']);
});

test('T02 repeated and unobtainable requests stop as evidence gaps',async()=>{
  const ctx = context();
  ctx.requestedSources = retry(ctx).requestedSources;
  assert.throws(()=>retry(ctx),{code:'platform_evidence_gap'});
  await assert.rejects(designSnapshot(ctx,async()=>new Map()),{code:'platform_evidence_gap'});
});

const file = 'Assets/Courtyard/Sub/Foo.cs';
const task = {id:'A',writePaths:[file],requirementIds:['REQ-001']};
const taskPlan = {source:'supervised-stages',tasks:[task]};
test('T03 prose, duplicate findings and matrix numbering do not reset design guard',()=>{
  const state = {taskPlan,designReview:{blockingFindings:[{code:'DR-05',target:'planning',path:'Assets\\A.cs',title:'first'}]}};
  const key = ()=>designEvidenceKey(state,'abc','planning');
  const first = key();
  const f = {code:'DR-05',target:'planning',path:'./Assets/A.cs',detail:'rewritten'};
  state.designReview = {testPlan:{testMatrix:[{id:'TM-123'}]},blockingFindings:[f,f]};
  assert.equal(key(),first);
  f.path='Assets/B.cs';
  assert.notEqual(key(),first);
});

const route = (id,state={},target='planning')=>resolveDesignReviewReworkTarget({blockingFindings:[{id,target}]},enabled,state);
test('T04 spec and missing M1 return to editable spec only',()=>{
  assert.equal(route('DR-P07'),'spec');
  assert.equal(route('DRF-01',{},'spec'),'spec');
  assert.equal(route('DR-P10'),'spec');
  assert.equal(route('DR-P07',{specFrozen:true}),null);
});
test('T05 allocation and M1 ownership return to planning',()=>{
  for (const id of ['DR-P08','DR-P09']) assert.equal(route(id),'planning');
  assert.equal(route('DR-P10',{spec:{presentationSpec:{scenarios:[{milestone:'M1'}]}}}),'planning');
});

const scope = options=>deriveUnityWriteScope({isUnity:true,writePaths:[file],...options});
test('T06 exact asset grants only new companions',()=>{
  const rules = scope({exact:true});
  for (const p of [file,file+'.meta','Assets/Courtyard/Sub.meta','Assets/Courtyard.meta']) assert.ok(rules.isAllowed(p));
  for (const p of ['Assets.meta','Assets/Courtyard/Bad.cs',file+'/Bad.cs',file+'.meta/other']) assert.ok(!rules.isAllowed(p));
});
test('T07 trailing separators preserved as directory scope',()=>{
  assert.equal(sanitizeRepositoryPath('Assets\\Courtyard/'),'Assets/Courtyard');
  assert.ok(scope({writePaths:['Assets/Courtyard/']}).isAllowed(file+'.meta'));
  assert.equal(sanitizeRepositoryPath('Assets/../bad/'),null);
});
test('T08 existing metadata needs explicit ownership',()=>{
  const path = file+'.meta';
  const rules = scope({writePaths:['Assets'],existingPaths:[path]});
  for (const action of ['edit','delete','create']) assert.ok(!rules.isAllowed(path,{action}));
  assert.ok(!scope({}).isAllowed(path,{existedBefore:true}));
  assert.ok(scope({writePaths:[path],existingPaths:[path]}).isAllowed(path,{action:'edit'}));
  assert.ok(!scope({existingPaths:['Assets/Courtyard/Other.cs']}).isAllowed('Assets/Courtyard.meta'));
});
test('T09 protected assets and settings stay read-only',()=>{
  const rules = scope({writePaths:['Assets','Packages','ProjectSettings'],protectedMatcher:p=>p===file});
  for (const p of [file+'.meta','Assets/ExternalAssets/Art.png','Packages/manifest.json','ProjectSettings/ProjectVersion.txt']) assert.ok(!rules.isAllowed(p));
});
test('T10 parallel tasks have one deterministic folder owner',()=>{
  const sibling = {id:'B',writePaths:['Assets/Courtyard/Bar.cs']};
  for (const tasks of [[sibling,task],[task,sibling]]) {
    const owners = assignParentDirMetaOwners(tasks).filter(t=>workerWriteScope({engine:'unity'},t,t.writePaths).isAllowed('Assets/Courtyard.meta'));
    assert.deepEqual(owners.map(t=>t.id),['A']);
  }
});

const repositoryProfile = {engine:'unity'};
const spec = {requirements:[{id:'REQ-001',title:'显示场景标题'}],persistenceRequired:true};
const row = {id:'TM-001',reqId:'REQ-001',dimension:'HUD',scenario:'进入场景',expectedResult:'可见标题',inputType:'positive',viewport:'playmode'};
const cfg = {spec,taskPlan,repositoryProfile,workflowTemplate:'fast',executionMode:'brownfield',requirements:'显示场景标题'};
test('T11 Unity checklist, metadata and evidence channels avoid web assumptions',()=>{
  const dr = normalizeDesignReviewOutput({verdict:'revise',testPlan:{testMatrix:[row]},
    blockingFindings:[{id:'DRF-01',title:'DR-05 writePaths',detail:file+'.meta'}]},cfg);
  assert.equal(dr.verdict,'pass');
  assert.equal(dr.testPlan.testMatrix[0].viewport,'playmode');
  assert.equal(dr.checklist.length,6);
  const prompt = buildDesignReviewMessages(cfg)[0].content;
  assert.doesNotMatch(JSON.stringify(dr.checklist)+prompt,/SQLite|CSP|1280/iu);
  for (const token of ['editmode','playmode','player','snapshot_required','unity-write-scope']) assert.ok(prompt.includes(token));
});
test('T12 fast still needs observable positives and real risk coverage',()=>{
  const audit = (title,workflowTemplate='fast',check=row)=>reviewTestPlanCoverage({
    spec:{requirements:[{id:row.reqId,title}]},testMatrix:[check],workflowTemplate});
  assert.equal(audit('显示标题').verdict,'pass');
  assert.equal(audit('显示标题','standard').verdict,'revise');
  assert.equal(audit('显示标题','fast',{...row,expectedResult:''}).verdict,'revise');
  for (const title of ['按键输入','权限检查','状态切换','安全边界']) assert.deepEqual(audit(title).requirementCoverage[0].missingTypes,['negative','boundary']);
});
test('T13 M1 filters untagged future failures and frozen flows',()=>{
  const milestone = {id:'M1',tasks:[{experienceIds:['EXP-01']}]};
  const presentationSpec = {scenarios:[{id:'first',milestone:'M1'},{id:'next',milestone:'M2'}]};
  const experienceEvaluation = {scenarioResults:[{scenarioId:'next',verdict:'fail'}]};
  assert.deepEqual(milestoneExperienceIssues({milestone,presentationSpec,experienceEvaluation}),[]);
  experienceEvaluation.scenarioResults.push({scenarioId:'first',verdict:'fail'});
  assert.equal(milestoneExperienceIssues({milestone,presentationSpec,experienceEvaluation}).length,1);
  const requiredFlowIds = ['EXP-01','EXP-02'];
  const common = {requirements:'flows\n'+JSON.stringify(requiredFlowIds)};
  const scoped = milestoneOptions(common,{spec:{presentationSpec},runtimeProofPolicy:{requiredFlowIds}},milestone);
  assert.equal(scoped.spec.presentationSpec.scenarios.length,1);
  assert.equal(scoped.requirements,'flows\n["EXP-01"]');
});
test('T14 blocked M1 retains commit and stops before full precheck and API tests',async()=>{
  const ctx = {run:{},state:{}};
  const bf = {ok:false,blockedMilestone:'M1',headCommitSha:'abc',testResult:{ok:true,actualExecuted:true}};
  await assert.rejects(precheckCoding(ctx,bf),{code:'milestone_blocked',recoverable:true});
  assert.equal(ctx.state.brownfield.headCommitSha,'abc');
  assert.equal(ctx.run.blockedMilestone,'M1');
  await assert.rejects(execApiTestNode(ctx),{code:'milestone_blocked'});
});

const input = {repositoryProfile,requirements:'需要可运行 Windows standalone .exe',platform:'win32'};
const policy = {required:true,runtime:'unity',target:'windows',requiredFlowIds:['move']};
const binding = {candidateCommit:'abc',executionId:'run'};
const proof = {schemaVersion:1,runtime:'unity',target:'windows',commitSha:'abc',executionId:'run',
  flows:[{id:'move',after:1,ok:true}],blockingIssues:[],ok:true};
test('T15 existing Unity repo without MCP gets the platform contract',()=>{
  const deliveryStrategy = resolveUnityDeliveryStrategy(input);
  assert.equal(deliveryStrategy,'unity_platform_windows');
  assert.ok(requested({...input,state:{repositoryProfile}}));
  assert.match(formatRuntimeProofContract(policy,{deliveryStrategy}),/由平台/u);
  assert.equal(resolveUnityDeliveryStrategy({...input,repositoryProfile:{}}),'non_unity');
});
test('T16 only matching receipt completes candidate PlayMode proof',()=>{
  const bf = {deliveryStrategy:resolveUnityDeliveryStrategy(input)};
  const evaluate = (data,candidate)=>evaluateRuntimeProof(data,{policy,...binding,stage:windowsStage(bf,candidate)}).ok;
  assert.ok(evaluate(proof,true));
  assert.ok(!evaluate(proof,false));
  const receipt = {commitSha:'abc',executionId:'run',buildOk:true,bootOk:true};
  assert.ok(evaluate(mergePlatformWindowsProof(proof,receipt,binding),false));
  assert.ok(!evaluate(mergePlatformWindowsProof(proof,{...receipt,executionId:'old'},binding),false));
});
test('T17 editor and repository delivery have different proof obligations',()=>{
  for (const [manifest,expected] of [[{},'unity_editor_only'],[{commands:{build:'build.cmd'}},'unity_editor_only'],
    [{runtimeProof:{deliveryStrategy:'unity_repository_build'}},'unity_repository_build']]) {
    const deliveryStrategy = resolveUnityDeliveryStrategy({...input,requirements:'Editor only',manifest});
    assert.equal(deliveryStrategy,expected);
    assert.doesNotMatch(formatRuntimeProofContract(policy,{deliveryStrategy}),/由平台/u);
    const stage = windowsStage({deliveryStrategy},true);
    assert.equal(evaluateRuntimeProof(proof,{policy,...binding,stage}).ok,expected==='unity_editor_only');
  }
});
test('T18 verification entries are tracked, bounded and safe',()=>{
  const files = [script,'package.json','Packages/manifest.json','ProjectSettings/ProjectVersion.txt','scripts/start.js','scripts/test.js'];
  const existingPaths = [...files,'.env',...Array.from({length:6},(_,i)=>'Assets/Tests/T'+i+'.asmdef')];
  const paths = verificationEvidencePaths({existingPaths,testCommands:[{command:'node scripts/test.js'}]},
    {commands:{start:'node scripts/start.js',build:'node absent.js'}});
  assert.deepEqual(paths.filter(p=>p.endsWith('.asmdef')).length,4);
  for (const p of files) assert.ok(paths.includes(p),p);
  assert.ok(!paths.includes('absent.js') && !paths.includes('.env'));
});
