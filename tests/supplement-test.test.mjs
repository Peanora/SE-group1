import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { snapshotRepo } from './helpers/supplement-snapshot.mjs';
import { detectSupplementStack, validateSupplementScript, runSupplementTest, supplementTestMatches } from '../lib/agentic/workflow/supplement-test.mjs';
import { formatApiTestDetail } from '../lib/agentic/workflow/brownfield-runner.mjs';

test('stack selection and script guards',()=>{
  for (const [file,expected] of [['a.py','python'],['a.cs','dotnet'],['a.js','node'],['sum.mjs','node'],['a.txt',null]])
    assert.equal(detectSupplementStack({changedFiles:[file],existingPaths:['Tests.csproj','Lib.csproj']}),expected);
  assert.equal(detectSupplementStack({changedFiles:['a.cs'],existingPaths:['LibTests.csproj']}),null);
  for (const [stack,code] of [['python','import subprocess'],['python','import requests'],['node','node:child_process'],['dotnet','Process.Start()'],
    ['node','import { x } from "../src/app.mjs"'],['node','https://localhost.example'],['node','http://127.0.0.1.evil/x'],['node','http://evil'],['node','../../secret'],['python','.env'],['node','中'.repeat(9000)]])
    assert.throws(()=>validateSupplementScript(stack,code));
  validateSupplementScript('node','fetch(`http://127.0.0.1:${srv.server.address().port}/api`)');
  validateSupplementScript('node','const base = "http://127.0.0.1:" + port;');
  validateSupplementScript('python','def test_invalid_requests():\n    requests = [-1, 0]\n    assert len(requests) == 2\n');
});

async function fixture(t,file='calc.mjs',code="import {n} from './calc.mjs'; if(n!==2) throw Error('wrong')") {
  const {worktreePath,revision}=await snapshotRepo(t);
  const bf={baseCommitSha:revision({[file]:'export const n=1'}),headCommitSha:revision({[file]:'export const n=2'}),worktreePath,diff:{changedFiles:[file]}};
  return {state:{brownfield:bf,supplementRequest:{}},run:{id:'run'},requirements:'n=2',tracer:{registerArtifact(){}},
    resolveLlm:()=>({chat:async()=>({content:JSON.stringify({code})})})};
}

test('real Node baseline and candidate, frozen digest and revision binding',async t=>{
  const ctx=await fixture(t);
  assert.equal((await runSupplementTest(ctx)).ok,true);
  assert.equal(supplementTestMatches(ctx.state),true);
  ctx.state.brownfield.headCommitSha='other';
  assert.equal(supplementTestMatches(ctx.state),false);
  ctx.state.supplementPlan.code+=' ';
  await assert.rejects(runSupplementTest(ctx),/摘要/);
});

test('isolated pytest snapshots reject vacuous and failed candidates',async t=>{
  const ctx=await fixture(t,'a.py','assert True');
  const dirs=new Set();
  const run=exitCode=>async ({cwd,args,env})=>{
    dirs.add(cwd);
    assert.equal(env.PYTHONDONTWRITEBYTECODE,'1');
    assert.deepEqual(args,['-m','pytest','-q','_taskflow_supplement_test.py']);
    assert.equal(await readFile(path.join(cwd,args.at(-1)),'utf8'),'assert True');
    return {exitCode,stderr:'bad output'};
  };
  await assert.rejects(runSupplementTest(ctx,run(0)),/基线/);
  ctx.resolveLlm=()=>assert.fail();
  await assert.rejects(runSupplementTest(ctx,run(1)),/编码节点/);
  assert.equal(dirs.size,4);
  assert.match(formatApiTestDetail(ctx),/bad output/);
});

test('dotnet harness references the non-test project and preserves target framework',async t=>{
  const ctx=await fixture(t,'Rules.cs','Console.WriteLine("passed");');
  const {worktreePath,revision}=await snapshotRepo(t);
  const files={'Tests.csproj':'<Project/>','Rules.csproj':'<Project><TargetFramework>net9.0</TargetFramework></Project>'};
  Object.assign(ctx.state.brownfield,{worktreePath,inspection:{existingPaths:Object.keys(files)},
    baseCommitSha:revision(files),headCommitSha:revision({...files,'Rules.cs':'class Rules {}'})});
  let calls=0;
  await runSupplementTest(ctx,async ({command,args,cwd})=>{
    assert.equal(command,'dotnet');
    assert.deepEqual(args,['run','--project','_taskflow_verify/_TaskflowVerify.csproj','--nologo']);
    const xml=await readFile(path.join(cwd,args[2]),'utf8');
    assert.ok(xml.includes('../Rules.csproj'));
    assert.ok(xml.includes('net9.0'));
    return {exitCode:calls++===0 ? 1 : 0};
  });
});
