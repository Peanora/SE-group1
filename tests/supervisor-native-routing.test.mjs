import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createDesktopWorkflows} from '../desktop/cli/workflow.mjs';
import {createNativeCoder,createNativeSessions} from '../desktop/cli/native-coder.mjs';
import {openProjectMemoryStore} from '../lib/agentic/memory/project-memory-store.mjs';
import {createWorkflowControlHandlers} from '../lib/agentic/workflow/controls.mjs';
const run={projectId:'p',id:'r'};
const spec=(targetId,model)=>({targetId,model,executor:'native'});
const overrides={frontend_visual:spec('cli-agy','neon'),backend_systems:spec('cli-codex','astra')};

test('capabilities route native workers, retain coding defaults and isolate non-coding roles',()=>{
  const launches=[];
  const registry={view:()=>Object.values(overrides).map(x=>({id:x.targetId==='cli-codex'?'codex-local':x.targetId,role:true,configured:true})),
    resolve:(id,{model})=>({model}),requireLaunch:key=>{launches.push(key);return {key};}};
  const router=createDesktopWorkflows(registry,{},createNativeSessions());
  const raw={...spec('codex-local','base'),capabilityOverrides:overrides,overrides:{coding:spec('cli-agy','other')}};
  const selection=router.select(raw);
  for(const capability of ['frontend_visual','backend_systems','general']){
    assert.ok(router.resolve('coding',selection,run,{nodeId:'coding',capability}).nativeAgent);
  }
  router.resolve('review',selection,run,{nodeId:'review',capability:'frontend_visual'});
  assert.deepEqual(launches,['agy','codex','agy','codex']);
  assert.equal(router.selectSteps(raw,['coding']).coding.capabilityOverrides.frontend_visual.model,'neon');
  assert.throws(()=>router.select({...raw,capabilityOverrides:{unknown:overrides.frontend_visual}}));
  assert.throws(()=>router.select({...raw,capabilityOverrides:{frontend_visual:{...overrides.frontend_visual,nodeId:'review'}}}));
});
test('same-run native A B A, switching model, soft cap, restart and ephemeral defaults',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'seats-'));
  const workspace=path.join(root,'repo');
  await mkdir(workspace);
  const memoryStore=openProjectMemoryStore(path.join(root,'memory.sqlite'));
  t.after(async()=>{memoryStore.close();await rm(root,{recursive:true,force:true});});
  let nativeSessions=createNativeSessions({memoryStore});
  const seen=[];
  async function step(key,model,cap=false,which=run,reuseSession=true){
    const coder=createNativeCoder({launch:{key},model,run:which,nativeSessions,seatContextSoftCap:1000,
      execute:async opt=>{
        seen.push(opt.resumeConversationId || null);
        await writeFile(path.join(opt.cwd,'a.js'),'export default '+seen.length);
        return {text:'ok',conversationId:key+model,usage:{inputTokens:cap?1500:50},peakContextTokens:cap?1500:50};
      }});
    await coder.chat({messages:[{role:'user',content:'change a'}],purpose:'worker',
      nativeTask:{workspace,owner:'A',taskId:'T'+seen.length,reuseSession,writePaths:['a.js'],canWrite:p=>p==='a.js'}});
  }
  await step('agy','a');
  await step('codex','b');
  await step('codex','b');
  await step('agy','a');
  assert.deepEqual(seen,[null,null,null,'agya']);
  seen.length=0;
  nativeSessions=createNativeSessions({memoryStore,persistCodex:true});
  await step('codex','b');
  await step('codex','c');
  nativeSessions=createNativeSessions({memoryStore,persistCodex:true});
  await step('codex','b',true);
  await step('codex','b');
  await step('codex','b',false,{...run,id:'other'});
  await step('codex','b',false,run,false);
  assert.deepEqual(seen,[null,null,'codexb',null,null,null]);
});
test('mixed native interrupted writes cannot be silently retried',async()=>{
  const current={...run,status:'interrupted_recoverable',currentNodeId:'coding',executionMode:'brownfield',
    modelSelection:{executor:'managed',capabilityOverrides:overrides}};
  const controls=createWorkflowControlHandlers({store:{getRun:()=>({run:current})}});
  await assert.rejects(controls.resumeRun('p','r'),/原生/);
});
