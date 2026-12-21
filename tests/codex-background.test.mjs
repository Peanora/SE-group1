import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { openProjectMemoryStore } from '../lib/agentic/memory/project-memory-store.mjs';
import { createNativeCoder, createNativeReader, createNativeSessions } from '../desktop/cli/native-coder.mjs';

test('Codex workers never resume historical IDs and only validated scoped handoffs survive restart',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'tf-silent-'));
  const workspace=path.join(root,'repo');
  await mkdir(workspace);
  const file=path.join(root,'memory.sqlite');
  let memoryStore=openProjectMemoryStore(file);
  t.after(async()=>{memoryStore.close();await rm(root,{recursive:true,force:true});});
  memoryStore.saveRoleSession({projectId:'p',role:'dev:one',executor:'codex',sessionId:'legacy',model:'m'});
  const run={projectId:'p',id:'r'};
  const seen=[];
  async function step(taskId,invalid=false){
    const coder=createNativeCoder({launch:{key:'codex'},model:'m',run,nativeSessions:createNativeSessions({memoryStore}),
      execute:async opts=>{
        seen.push(opts);
        await writeFile(path.join(opts.cwd,invalid?'other.js':'task.js'),'ok');
        return {text:'private-output',conversationId:'hidden',usage:{inputTokens:92,outputTokens:5}};
      }});
    return coder.chat({purpose:'coding',messages:[],nativeTask:{taskId,owner:'one',workspace,writePaths:['task.js'],canWrite:p=>p==='task.js'}});
  }
  await assert.rejects(step('bad',true),/范围/u);
  await step('first');
  memoryStore.close();
  memoryStore=openProjectMemoryStore(file);
  await step('second');
  run.id='another';
  await step('third');
  for(const call of seen){
    assert.equal(call.resumeConversationId,undefined);
    assert.notEqual(call.persistThread,true);
    assert.doesNotMatch(call.prompt,/private-output|other\.js/u);
  }
  assert.match(seen[2].prompt,/first/u);
  assert.doesNotMatch(seen[3].prompt,/second/u);
  assert.equal(memoryStore.getRoleSession('p','dev:one').sessionId,'legacy');
});

test('Codex reviewers are independent, even for sequential calls on the same candidate',async()=>{
  const calls=[];
  const reader=createNativeReader({launch:{key:'codex'},model:'m',run:{projectId:'p',id:'r'},
    role:'review',scope:{nodeId:'review',commit:'sha',files:[]},execute:async opts=>{
      calls.push(opts);
      return {text:'ok',conversationId:'review-id',usage:{inputTokens:5,outputTokens:1}};
    }});
  for(const purpose of ['review_a','review_b']) await reader.chat({purpose,messages:[{role:'user',content:'check'}]});
  assert.deepEqual(calls.map(c=>c.resumeConversationId),[undefined,undefined]);
});

test('Codex design review gets bounded filtered evidence without shell or workspace writes',async()=>{
  const files=[
    {path:'node_modules/bad.js',content:'NO_CACHE'},
    {path:'.env',content:'NO_SECRET'},
    {path:'log.txt',content:'NO_LOG'},
    {path:'ProjectSettings/ProjectSettings.asset',content:'companyName: NO_PRIVATE\n  activeInputHandler: 1'},
    {path:'ProjectSettings/EditorBuildSettings.asset',content:'    path: Assets/Scenes/Start.unity'},
    {path:'app.js',content:'export function run() {}'},
    {path:'package.json',content:'{"scripts":{"test":"node --test"}}'},
    {path:'app.test.js',content:'assert.equal(run(),1)'},
    {path:'large.cs',content:'x'.repeat(50000)},
  ];
  for(const nodeId of ['design_review','planning','meeting','review']){
    let prompt;
    const reader=createNativeReader({launch:{key:'codex'},model:'m',reasoningEffort:'low',run:{projectId:'p',id:'r'},
      role:'spec',scope:{nodeId,commit:'sha',files},execute:async opts=>{
        assert.equal(opts.reasoningEffort,'low');
        prompt=opts.prompt;
        return {text:'ok',usage:{inputTokens:5,outputTokens:1}};
      }});
    await reader.chat({purpose:nodeId,messages:[{role:'user',content:'check app.js'}]});
    assert.doesNotMatch(prompt,/NO_CACHE|NO_SECRET|NO_LOG|NO_PRIVATE/);
    assert.ok(prompt.length<11000);
    if(nodeId==='meeting') assert.doesNotMatch(prompt,/export function run/);
    else {
      assert.match(prompt,/assert.equal\(run\(\),1\)/);
      assert.match(prompt,/export function run/);
      assert.match(prompt,/node --test/);
      assert.match(prompt,/activeInputHandler: 1/);
      assert.match(prompt,/Start\.unity/);
      assert.match(prompt,/do NOT edit files or run shell commands/);
    }
  }
});
