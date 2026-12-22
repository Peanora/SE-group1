import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { encodeRgbaPng } from '../lib/runtime/binary-assets.mjs';
import { normalizeVisualPolishConfig } from '../lib/runtime/project-manifest.mjs';
import * as assets from '../lib/runtime/external-asset-pool.mjs';
import * as qa from '../lib/agentic/workflow/visual-qa-loop.mjs';
import * as runner from '../lib/agentic/workflow/brownfield-runner.mjs';
import * as nodes from '../lib/agentic/workflow/brownfield-nodes.mjs';
import * as milestones from '../lib/agentic/workflow/auto-milestone.mjs';
import { canAddTasks } from '../lib/agentic/workflow/follow-up-waves.mjs';
import { directRepair } from '../lib/agentic/workflow/director.mjs';

async function fixture(t) {
  const root=await mkdtemp(path.join(os.tmpdir(),'tf-v21-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'visual-qa'));
  return root;
}
function frame(low,high) {
  const pixels=Buffer.alloc(4096,255);
  for(let i=0;i<1024;i++) pixels.fill(i<700?low:high,i*4,i*4+3);
  return encodeRgbaPng(32,32,pixels);
}
const tracer={log(){},registerArtifact(){},finishNode(){}};
const manifest={visualPolish:{enabled:true}};

test('director forwards bounded defects and metrics',async()=>{
  let failure;
  const defect={bugId:'b',target:'src/view',symptom:'x'.repeat(400),rootCause:'y'.repeat(300)};
  const state={review:{blockingCodeDefects:Array(9).fill(defect)},brownfield:{diff:{changedFiles:[]}},
    visualQa:{screenshots:Array(8).fill({path:'a.png',meanLuma:23,crushedBlackRatio:0.8}),blockingIssues:Array(7).fill('dark')}};
  const ctx={state,graph:{},requirements:'test',ac:new AbortController(),tracer,
    guardedResolveLlm:()=>({chat:async({messages})=>{
      failure=JSON.parse(messages.find(m=>m.role==='user').content).failure;
      return {content:JSON.stringify({action:'repair',reason:'fix exposure'})};
    }})};
  await directRepair(ctx,'review',{targetNodeId:'coding'},Error('dark'));
  assert.equal(failure.codeDefects.length,6);
  assert.deepEqual(failure.codeDefects[0],{bugId:'b',target:'src/view',detail:'x'.repeat(280),rootCause:'y'.repeat(200)});
  assert.equal(failure.visualQa.screenshotCount,8);
  assert.equal(failure.visualQa.screenshots.length,6);
  assert.equal(failure.visualQa.screenshots[0].crushedBlackRatio,0.8);
  assert.equal(failure.visualQa.blockingIssues.length,5);
});

test('manual retry resets session only, resume retains spent rounds',()=>{
  const state={brownfield:{worktreePath:'repo'},directorRounds:{preCoding:1,postCoding:2},directorLog:[{}],reworkHistory:[{}]};
  const ctx={state,startFromNodeId:'review',run:{dispatchPolicy:'supervisor-v1',autoReworkCount:2},graph:{maxReworkRounds:3,nodes:[]}};
  assert.equal(runner.directedLimits({...ctx,resumeDirector:true}).counts.postCoding,2);
  const {counts,budgets}=runner.directedLimits(ctx);
  assert.deepEqual(counts,{preCoding:1,postCoding:0});
  assert.equal(budgets.postCoding,2);
  assert.ok(canAddTasks(ctx,{budgets}));
  counts.postCoding++;
  assert.equal(runner.directedLimits({...ctx,resumeDirector:true}).counts.postCoding,1);
  state.directorRounds.postCoding++;
  assert.equal(canAddTasks(ctx,{budgets}),false);
  assert.equal(runner.directedLimits({...ctx,resumeDirector:true}).counts.postCoding,2);
  assert.equal(state.directorRoundOffset,2);
  assert.equal(ctx.run.autoReworkCount,2);
  assert.equal(state.directorLog.length,1);
  assert.equal(state.reworkHistory.length,1);
});

test('PNG shadow thresholds, opt outs and independent blank gate',()=>{
  const dark=qa.inspectPngVisualMetrics(frame(10,100));
  assert.equal(dark.crushedBlackRatio,0.684);
  assert.equal(qa.inspectPngVisualMetrics(Buffer.from('bad')).crushedBlackRatio,0);
  const gate=(shot,opts={})=>qa.evaluateApiTestVisualGate({screenshots:[{path:'a.png',...shot}]},
    {polishConfig:normalizeVisualPolishConfig({enabled:true,...opts})});
  assert.match(gate(dark).blockingIssues[0],/crushedBlackRatio.*meanLuma.*a.png/u);
  for(const opts of [{enabled:false},{allowDarkTheme:true},{forbidShadowCrush:false},{minMeanLuma:dark.meanLuma},{maxCrushedBlackRatio:0.684}])
    assert.ok(gate(dark,opts).ok);
  assert.ok(gate(qa.inspectPngVisualMetrics(frame(80,160))).ok);
  assert.ok(!gate(qa.inspectPngVisualMetrics(frame(255,255))).ok);
  assert.ok(!gate({hyperSatRatio:0.5}).ok);
  assert.ok(!qa.evaluateApiTestVisualGate({blockingIssues:['blank']}).ok);
});

test('asset headers, incomplete kits and read-only discovery',async t=>{
  const root=await fixture(t);
  const source=path.join(root,'pool');
  const dir=path.join(source,'lib');
  await mkdir(path.join(dir,'kit'),{recursive:true});
  for(const name of ['Texture2D','TextureCube','PackedLevelActor']){
    const p=path.join(dir,name+'.uasset');
    await writeFile(p,'\0'+name+'\0StaticMesh');
    assert.equal((await assets.inspectAssetMetadata(p)).assetClass,name);
  }
  const late=path.join(dir,'late.uasset');
  await writeFile(late,' '.repeat(16384)+'World');
  assert.equal(await assets.inspectAssetMetadata(late),null);
  for(const name of ['a.jpg','b.png']) await writeFile(path.join(dir,'kit',name),'');
  const before=await readdir(source,{recursive:true});
  const cat=await assets.scanExternalAssetCatalog(root,[{source,mount:'Content/Pool'}]);
  assert.deepEqual(cat.incompleteKits,[{path:'Content/Pool/lib/kit',textureCount:2,reason:'missing_geometry_asset'}]);
  const prompt=assets.formatExternalAssetCatalogPrompt(cat);
  assert.match(prompt,/\[TextureCube\]/u);
  assert.match(prompt,/残缺套件.*lib\/kit/u);
  cat.categories.other.push(...Array(100).fill({path:'文件'.repeat(30)}));
  const limited=assets.formatExternalAssetCatalogPrompt(cat);
  assert.ok(Buffer.byteLength(limited)<=4088);
  assert.match(limited,/残缺套件.*lib\/kit/u);
  await writeFile(path.join(dir,'kit','model.fbx'),'');
  await mkdir(path.join(dir,'kit','Textures'),{recursive:true});
  for(const name of ['albedo.jpg','normal.jpg']) await writeFile(path.join(dir,'kit','Textures',name),'');
  assert.equal((await assets.scanExternalAssetCatalog(root,[{source,mount:'Content/Pool'}])).incompleteKits.length,0);
  await rm(path.join(dir,'kit','Textures'),{recursive:true,force:true});
  await rm(path.join(dir,'kit','model.fbx'));
  const found=await assets.discoverLocalAssetPoolLibraries({env:{TASKFLOW_EXTERNAL_ASSETS_DIR:source},extraDirs:[source]});
  assert.equal(found.pools.filter(p=>p===source).length,1);
  const lib=found.libraries.find(l=>l.source===dir);
  assert.equal(lib.assetCount,6);
  assert.equal(lib.incompleteKits.length,1);
  assert.deepEqual(lib.sampleClasses,{Texture2D:1,TextureCube:1,PackedLevelActor:1});
  assert.deepEqual(await readdir(source,{recursive:true}),before);
});

test('early checkpoint repairs once, skips stale and final frames',async t=>{
  const root=await fixture(t);
  const file=path.join(root,'visual-qa','render.png');
  const run=async(index,runPass)=>milestones.executeMilestoneWithAutoRepair({
    ctx:{state:{onboarding:{manifest}},tracer},milestone:{id:'M1',index,tasks:[]},
    total:2,integrationWt:{worktreePath:root},runPass});
  const calls=[];
  const pass=async({repairNote})=>{
    calls.push(repairNote);
    await writeFile(file,repairNote?frame(80,160):frame(10,100));
    return {ok:true,headCommitSha:'a'.repeat(40)};
  };
  const {summaryRow}=await run(1,pass);
  assert.equal(calls.length,2);
  assert.match(calls[1],/crushedBlackRatio/u);
  assert.ok(summaryRow.visualQa.ok);
  assert.equal(summaryRow.visualQa.initial.ok,false);
  const idle=async()=>({ok:true,headCommitSha:'a'.repeat(40)});
  assert.equal((await run(1,idle)).summaryRow.visualQa,undefined);
  assert.equal((await run(2,pass)).summaryRow.visualQa,undefined);
  assert.equal(calls.length,3);
  await rm(file);
  assert.equal((await run(1,idle)).summaryRow.visualQa,undefined);
});

test('api_test ignores old blank frames and blocks new dark frames',async t=>{
  const worktreePath=await fixture(t);
  const state={brownfield:{worktreePath},onboarding:{manifest}};
  const artifacts=[];
  const ctx={state,run:{worktreePath},ac:new AbortController(),graph:{},startFromNodeId:'api_test',
    tracer:{...tracer,registerArtifact:a=>artifacts.push(a.name)},
    inspectWorktree:async()=>({exists:true,isGitRepo:true,dirty:false,headCommitSha:'a'.repeat(40),treeSha:'b'.repeat(40),expectedCommand:'npm test'}),
    runRepoVerify:async()=>({ok:true,actualExecuted:true,command:'npm test',exitCode:0})};
  const file=path.join(worktreePath,'visual-qa','old.png');
  await writeFile(file,frame(0,0));
  await nodes.execApiTestNode(ctx);
  assert.equal(state.visualQa,undefined);
  for(let i=0;i<9;i++) await writeFile(path.join(worktreePath,'visual-qa',i+'.png'),frame(0,0));
  const verify=ctx.runRepoVerify;
  ctx.runRepoVerify=async()=>{await writeFile(file,frame(10,100));return verify()};
  await assert.rejects(nodes.execApiTestNode(ctx),/crushedBlackRatio/u);
  assert.equal(state.visualQa.candidateCommit,'a'.repeat(40));
  assert.equal(state.visualQa.screenshotCount,1);
  assert.ok(artifacts.includes('api-test-visual-qa.json'));
  ctx.runRepoVerify=verify;
  await nodes.execApiTestNode(ctx);
});

test('blank milestone cannot pass without refreshed evidence or loop',async t=>{
  const root=await fixture(t);
  const events=[];
  let calls=0;
  const ctx={state:{},tracer:{...tracer,log:(_node,_level,event)=>events.push(event)}};
  const {summaryRow}=await milestones.executeMilestoneWithAutoRepair({
    ctx,milestone:{id:'M1',index:1,tasks:[]},total:2,integrationWt:{worktreePath:root},
    runPass:async({repairNote})=>{
      calls++;
      if (!repairNote) await writeFile(path.join(root,'visual-qa','blank.png'),frame(255,255));
      else assert.match(repairNote,/blank.png/u);
      return {ok:true,headCommitSha:'abc'};
    }});
  assert.equal(calls,2);
  assert.ok(events.includes('early_visual_checkpoint'));
  assert.equal(summaryRow.ok,false);
  assert.equal(summaryRow.visualQa.initial.blankCount,1);
  assert.equal(summaryRow.visualQa.screenshotCount,0);
});
