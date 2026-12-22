import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { startServer } from '../server.mjs';
import { bootstrapUnity, copyUnityEntries, localUnityId } from '../lib/runtime/unity-bootstrap.mjs';
import { pipelineHandshakeFailed, reconcileImportedAssets, verifySnapshot } from '../lib/runtime/unity-candidate.mjs';
import { unityIntent } from '../lib/runtime/unity-intent.mjs';
import { matchesUnityBaseline } from '../lib/runtime/unity-baseline.mjs';
import { detectLocalUnityCli } from '../lib/integrations/mcp-nl-installer.mjs';

async function folder(t) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'tf-empty-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4}));
  return dir;
}
test('empty-folder intent discriminates Unity, 2D, simulation and browser tasks',()=>{
  assert.equal(unityIntent('做一个三维海上吊装仿真系统'),'urp-blank');
  assert.equal(unityIntent('Unity 6 2D 横版平台游戏'),'2d');
  assert.equal(unityIntent('用 Unity 做海洋场景'),'urp-blank');
  for (const input of ['三维网页游戏','不用Unity，做三维游戏','Godot 2D 游戏','community website','添加导航栏',null]) {
    assert.equal(unityIntent(input),null);
  }
});
test('only malformed Unity startup handshakes qualify for a status replay',()=>{
  const check=(tool,summary)=>pipelineHandshakeFailed({ok:false,results:[{ok:false,tool,summary}]});
  const invalid='MCP 工具返回错误回执：Invalid response format from Pipeline server';
  assert.equal(check('editor.status',invalid),true);
  assert.equal(check('editor.status','wrong project'),false);
  assert.equal(check('console.status',invalid),false);
  assert.equal(check('script.recompile_status','error CS0117'),false);
});

test('existing folders and plain empty folders are left alone',async t=>{
  const dir=await folder(t);
  assert.equal(await bootstrapUnity(dir,'做网页'),false);
  assert.deepEqual(await readdir(dir),[]);
  await writeFile(path.join(dir,'.keep'),'mine');
  assert.equal(await bootstrapUnity(dir,'做Unity游戏'),false);
  assert.deepEqual(await readdir(dir),['.keep']);
  assert.equal(await readFile(path.join(dir,'.keep'),'utf8'),'mine');
});

const hasEditor=process.platform==='win32' && detectLocalUnityCli().found &&
  (process.env.UNITY_EDITOR_PATH || (await readdir(path.join(process.env.ProgramFiles || 'C:\\Program Files','Unity','Hub','Editor')).catch(()=>[]))
    .some(v=>v.startsWith('6000.')));
test('desktop inspection creates a pinned Unity baseline once and leaves a clean reusable project',{skip:!hasEditor},async t=>{
  const root=await folder(t);
  const repoPath=path.join(root,'吊装 演练');
  await mkdir(repoPath);
  const app=await startServer({dataDir:path.join(root,'data'),port:0,loadEnv:false,teamEnabled:false});
  const inspect=async opts=>{
    const res=await fetch(app.url+'/api/git-repos/inspect',{method:'POST',headers:{'content-type':'application/json',origin:app.url},
      body:JSON.stringify({repoPath,bootstrapRequest:'做一个三维吊装仿真',...opts})});
    return {status:res.status,...await res.json()};
  };
  try {
    assert.equal((await inspect({})).status,422);
    assert.deepEqual(await readdir(repoPath),[]);
    const created=await inspect({autoInit:true});
    assert.equal(created.status,200,JSON.stringify(created.error));
    assert.equal(created.repo.techStack,'unity');
    assert.equal(created.repo.initialized,true);
    assert.equal(created.repo.testCommands[0].command,'node scripts/run-unity-tests.mjs');
    assert.equal(created.onboarding.manifest.mcpVerifiers.length,3);
    assert.ok(created.onboarding.manifest.mcpVerifiers.every(v=>v.serverId===localUnityId));
    const git=(...args)=>execFileSync('git',args,{cwd:repoPath,windowsHide:true,encoding:'utf8'}).trim();
    assert.equal(git('status','--porcelain'),'');
    assert.match(git('show','HEAD:Packages/manifest.json'),/com\.unity\.pipeline/u);
    assert.match(git('show','HEAD:ProjectSettings/EditorBuildSettings.asset'),/SampleScene.unity/u);
    assert.match(git('show','HEAD:Assets/Tests/PlayMode/BootstrapPlayMode.cs'),/LoadSceneAsync/u);
    assert.equal((await inspect({autoInit:true})).repo.sourceCommit,created.repo.sourceCommit);
    assert.equal(git('rev-list','--count','HEAD'),'1');
    const matches = () => matchesUnityBaseline(app.store.directory,repoPath,created.repo.sourceCommit);
    assert.equal(await matches(),true);
    await writeFile(path.join(repoPath,'scripts','run-unity-tests.mjs'),'external edit');
    assert.equal(await matches(),false);
  } finally { await app.close(); }
});

test('generated PlayMode tests route input to the game only in headless Input System projects',async t=>{
  const {writeUnityTests}=await import('../lib/runtime/unity-bootstrap.mjs');
  for (const enabled of [false,true]) {
    const root=await folder(t);
    await writeUnityTests(root,enabled ? {'com.unity.inputsystem':'1.19.0'} : {});
    const play=path.join(root,'Assets/Tests/PlayMode');
    const file=path.join(play,'TaskflowBatchInput.cs');
    const asm=JSON.parse(await readFile(path.join(play,'BootstrapPlayMode.asmdef'),'utf8'));
    assert.equal((asm.references || []).includes('Unity.InputSystem'),enabled);
    assert.deepEqual(asm.optionalUnityReferences,['TestAssemblies']);
    if (!enabled) {
      await assert.rejects(readFile(file),{code:'ENOENT'});
      continue;
    }
    const code=await readFile(file,'utf8');
    assert.match(code,/#if UNITY_EDITOR && ENABLE_INPUT_SYSTEM/);
    assert.match(code,/if \(!Application\.isBatchMode\) return;/);
    assert.match(code,/BeforeSceneLoad/);
    assert.match(code,/BackgroundBehavior.IgnoreFocus/);
    assert.match(code,/AllDeviceInputAlwaysGoesToGameView/);
    assert.doesNotMatch(code,/QueueStateEvent|Assert|\.Update\(/);
  }
});

test('Unity copies staged entries into an existing empty folder without overwriting files',async t=>{
  const base=await folder(t);
  const repo=path.join(base,'stage');
  const root=path.join(base,'target');
  await mkdir(path.join(repo,'Assets'),{recursive:true});
  await mkdir(root);
  await writeFile(path.join(repo,'Assets','scene'),'scene');
  await writeFile(path.join(repo,'.gitignore'),'original');
  await copyUnityEntries(repo,root);
  assert.equal(await readFile(path.join(root,'Assets','scene'),'utf8'),'scene');
  const file=path.join(root,'.gitignore');
  assert.equal(await readFile(file,'utf8'),'original');
  await writeFile(file,'keep');
  await assert.rejects(copyUnityEntries(repo,root),{code:'ERR_FS_CP_EEXIST'});
  assert.equal(await readFile(file,'utf8'),'keep');
});

test('reconcileImportedAssets accepts Unity UPM packages-lock.json resolution only when manifest.json is unchanged',async t=>{
  const root=await folder(t);
  await mkdir(path.join(root,'Packages'),{recursive:true});
  const manifest=Buffer.from(JSON.stringify({dependencies:{'com.unity.cloud.gltfast':'6.22.0'}},null,2));
  const oldLock=Buffer.from(JSON.stringify({dependencies:{}},null,2));
  const newLock=Buffer.from(JSON.stringify({dependencies:{'com.unity.cloud.gltfast':{version:'6.22.0'}}},null,2));
  await writeFile(path.join(root,'Packages','manifest.json'),manifest);
  await writeFile(path.join(root,'Packages','packages-lock.json'),newLock);
  const files=new Map([['Packages/manifest.json',manifest],['Packages/packages-lock.json',oldLock]]);
  const {checkedFiles,normalizedAssets}=await reconcileImportedAssets(root,files);
  assert.equal(normalizedAssets.length,1);
  assert.equal(normalizedAssets[0].file,'Packages/packages-lock.json');
  await verifySnapshot(root,checkedFiles);

  await writeFile(path.join(root,'Packages','packages-lock.json'),'not-json');
  await assert.rejects(reconcileImportedAssets(root,files),/导入包锁格式无效/u);

  await writeFile(path.join(root,'Packages','packages-lock.json'),newLock);
  await writeFile(path.join(root,'Packages','manifest.json'),Buffer.from('{}'));
  await assert.rejects(reconcileImportedAssets(root,files),/文件已变化/u);
});
