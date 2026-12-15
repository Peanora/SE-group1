import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCodingStageLoop } from '../lib/agentic/coder/stage-loop.mjs';
import { readProjectFiles } from '../lib/runtime/project-files.mjs';
import { installWebShell, verifyWebShell } from '../lib/runtime/web-delivery.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';

const app = { path:'src/app.mjs',content:'export async function createApp() {return {async handle(){return {status:200,body:"hello"}}}}' };
async function context(t, respond) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'tf-native-stage-'));
  t.after(() => rm(workspace,{recursive:true,force:true}));
  await installWebShell({workspace});
  return {
    workspace, combinedSignal:new AbortController().signal, rawLlm:{nativeAgent:true}, turns:0, maxTurns:3,
    toolLog:[], onProgress(){}, requirements:'hello', attempt:1,
    async wrappedChat(opts) {
      assert.equal(opts.nativeTask.workspace,workspace);
      assert.ok(!opts.tools);
      assert.equal(opts.nativeTask.canWrite('server.mjs'),false);
      assert.equal(opts.nativeTask.canWrite('src/app.mjs'),true);
      assert.doesNotMatch(opts.messages[0].content,/call .finish.|call .run_self_check./iu);
      return { changes:respond(opts,this.turns),toolCalls:[],content:'implemented' };
    },
    async executeSelfCheck() {
      const files = await readProjectFiles(workspace);
      if (!files.some(f=>f.path==='public/index.html')) return {ok:false,error:'missing html'};
      this.lastSelfCheckHash = computeSourceHash(files);
      this.lastSelfCheckPassed = true;
      return {ok:true};
    },
  };
}
test('greenfield native changes require independent checks and get diagnostic feedback before acceptance', async t=>{
  const ctx=await context(t,(opts,n)=>{
    if(n===1)return [app];
    assert.match(opts.messages.at(-1).content,/missing html/);
    return [{path:'public/index.html',content:'<!DOCTYPE html><title>hi</title>'}];
  });
  const outcome=await runCodingStageLoop(ctx,{stageMaxTurns:3,requireFullSelfCheck:true});
  assert.ok(outcome.ok,outcome.error);
  assert.equal(ctx.turns,2);
  assert.equal((await readProjectFiles(ctx.workspace)).length,2);
  await verifyWebShell({workspace:ctx.workspace});
});

test('one forbidden path blocks the full greenfield import', async t=>{
  const ctx=await context(t,()=>[app,{path:'server.mjs',content:'break'}]);
  await assert.rejects(runCodingStageLoop(ctx,{stageMaxTurns:1,requireFullSelfCheck:true}),/platform-owned|写入范围|受保护/);
  assert.deepEqual(await readProjectFiles(ctx.workspace),[]);
  await verifyWebShell({workspace:ctx.workspace});
});
