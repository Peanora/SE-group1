import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, truncate, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as assets from '../lib/runtime/external-asset-pool.mjs';
import * as qa from '../lib/agentic/workflow/visual-qa-loop.mjs';
import * as nodes from '../lib/agentic/workflow/brownfield-nodes.mjs';
import * as mcp from '../scripts/unreal-mcp-server.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'perf-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'visual-qa'));
  return root;
}

test('catalog tags threshold sizes and reserves UTF-8 space for both warnings', async t => {
  const root = await fixture(t);
  const source = path.join(root, 'pool');
  await mkdir(source);
  const mib = 1024 ** 2;
  for (const [name, size] of [['mesh.FBX', 15*mib], ['map.png', 10*mib], ['small.obj', 15*mib-1]]) {
    await writeFile(path.join(source,name), '');
    await truncate(path.join(source,name), size);
  }
  const catalog = await assets.scanExternalAssetCatalog(root, [{source, mount:'Art'}]);
  const entries = Object.values(catalog.categories).flat();
  assert.equal(entries.find(e=>e.path==='Art/small.obj').perfTag,null);
  assert.equal(entries.find(e=>e.path==='Art/mesh.FBX').sizeBytes,15*mib);
  assert.deepEqual(catalog.heavyweightAssets.sort((a,b)=>a.sizeMB-b.sizeMB), [
    {path:'Art/map.png', sizeMB:10, perfTag:'ULTRA_RES_TEXTURE'},
    {path:'Art/mesh.FBX', sizeMB:15, perfTag:'HIGH_POLY_RAW_MESH'},
  ]);
  catalog.incompleteKits.push({path:'missing'});
  catalog.categories.extra = Array(100).fill({path:'纹理'.repeat(40)});
  const prompt = assets.formatExternalAssetCatalogPrompt(catalog);
  for (const phrase of ['HIGH_POLY 15MB','HIGH_RES_TEX 10MB','重量级原始资产','missing']) assert.ok(prompt.includes(phrase));
  assert.ok(Buffer.byteLength(prompt)<=4088);
});

test('report fallback and independent performance blockers', async t => {
  const root = await fixture(t);
  const gate = perfReport => qa.evaluateApiTestVisualGate(null,{perfReport});
  assert.equal(await qa.collectRuntimePerfReport(root),null);
  assert.ok(gate(null).ok);
  assert.ok(gate({ok:true,unboundedHighPolyInstances:30}).ok);
  const file = path.join(root,'visual-qa','perf-report.json');
  await writeFile(file,'{"performance":[]}');
  await writeFile(path.join(root,'visual-qa','ue-verify-report.json'),'{"perf":{"ok":false,"reason":"budget"}}');
  assert.match(gate(await qa.collectRuntimePerfReport(root)).blockingIssues.join(),/budget/u);
  for (const performance of [{nonNaniteRawMeshCount:1},{unboundedHighPolyInstances:'31'},
    {uncappedUltraResTextures:1},{ok:false,violations:['overflow']}]) {
    await writeFile(file,JSON.stringify({performance}));
    const report = await qa.collectRuntimePerfReport(root);
    assert.deepEqual(report,performance);
    assert.equal(gate(report).ok,false);
    assert.equal(gate(report).blockingIssues.length,1);
  }
});

test('3D review includes performance baseline', () => {
  for (const engine of ['unity','unreal','webgl']) {
    assert.match(qa.formatVisualQaReviewBlock({screenshots:[{}],blockingIssues:[]},{engine}),/5\) 检查运行时性能底线.*2048px.*blocking/u);
  }
});

test('api_test blocks performance failures without screenshots',async t=>{
  const worktreePath = await fixture(t);
  await writeFile(path.join(worktreePath,'visual-qa','perf-report.json'),'{"performance":{"ok":false,"reason":"over budget"}}');
  const state = {brownfield:{worktreePath},onboarding:{manifest:{}}};
  const ctx = {state,run:{worktreePath},ac:new AbortController(),graph:{},startFromNodeId:'api_test',
    tracer:{registerArtifact(){},finishNode(){}},
    inspectWorktree:async()=>({exists:true,isGitRepo:true,dirty:false,headCommitSha:'a'.repeat(40),treeSha:'b'.repeat(40),expectedCommand:'npm test'}),
    runRepoVerify:async()=>({ok:true,actualExecuted:true,command:'npm test',exitCode:0})};
  await assert.rejects(nodes.execApiTestNode(ctx),/over budget/u);
  assert.equal(state.brownfield.ok,false);
});

test('MCP reuses five-minute evidence only for unchanged passing projects', async t => {
  const root = await fixture(t);
  for (const folder of ['objects','refs']) await mkdir(path.join(root,'.git',folder),{recursive:true});
  await writeFile(path.join(root,'.git','HEAD'),'a'.repeat(40)+'\n');
  const commitSha = execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
  const file = path.join(root,'visual-qa','ue-verify-report.json');
  async function read(fields, minutes=5) {
    await writeFile(file,JSON.stringify({ok:true,commitSha,...fields}));
    const time = new Date(Date.now()-minutes*60000);
    await utimes(file,time,time);
    return mcp.readFreshProjectReport(root);
  }
  assert.ok(await read({}));
  assert.equal(await read({},11),null);
  assert.equal(await read({commitSha:'0'.repeat(40)}),null);
  for (const key of ['performance','perf']) assert.equal(await read({[key]:{ok:false}}),null);
  await mkdir(path.join(root,'Scripts'));
  await writeFile(path.join(root,'Scripts','verify.py'),'');
  assert.equal(await read({}),null);
});

test('partial merge resumes identical feedback and replans changed feedback from merged HEAD',()=>{
  const saved = {repair:{startPoint:'old'},feedback:'original'};
  const progress = {headCommitSha:'merged',completedTaskIds:['done'],statuses:{done:{status:'merged'},bad:{status:'failed'}}};
  const state = {teamAssignment:saved,brownfieldLayerProgress:progress,brownfield:{headCommitSha:'old'}};
  assert.equal(nodes.reuseTeamAssignment(state,'original'),saved);
  assert.equal(state.brownfieldLayerProgress,progress);
  assert.equal(nodes.reuseTeamAssignment(state,'changed'),null);
  assert.equal(state.brownfield.headCommitSha,'merged');
  assert.equal(state.teamAssignment,undefined);
  assert.equal(state.brownfieldLayerProgress,undefined);
});
