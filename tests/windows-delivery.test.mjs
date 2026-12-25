import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {checkBuildInputs, parseEnabledBuildScenes, resolveBuildScenes, validatePlayer, wantsWindowsPlayer} from '../lib/runtime/unity-windows.mjs';
import {prepareDelivery, shouldDeferWindowsDelivery, verifyDelivery} from '../lib/agentic/workflow/windows-delivery.mjs';

test('only explicit Windows delivery on a managed Unity run requests a player',async()=>{
  for(const request of ['提供可直接运行的 Unity 工程和 Windows 可执行程序','交付 Windows x64 Player','打包 game.exe'])
    assert.equal(wantsWindowsPlayer(request),true);
  for(const request of ['只在 Windows 编写 Unity 工程','无需打包 Windows 可执行程序','浏览器游戏'])
    assert.equal(wantsWindowsPlayer(request),false);
  assert.equal(await prepareDelivery({state:{},requirements:'提供 Windows 可执行程序'}),'');
});

test('editor serialization is recorded and script changes still invalidate the build',async t=>{
  const src=await mkdtemp(path.join(os.tmpdir(),'tf-settings-'));
  t.after(()=>rm(src,{force:true,recursive:true}));
  await mkdir(path.join(src,'ProjectSettings'));
  const setting='ProjectSettings/GraphicsSettings.asset';
  const inputs=new Map([[setting,Buffer.from('old')],['Game.cs',Buffer.from('code')]]);
  await writeFile(path.join(src,setting),'migrated');
  await writeFile(path.join(src,'Game.cs'),'code');
  const [change]=await checkBuildInputs(src,inputs);
  assert.equal(change.file,setting);
  assert.notEqual(change.before,change.after);
  await writeFile(path.join(src,'Game.cs'),'other');
  await assert.rejects(checkBuildInputs(src,inputs),/Game.cs/u);
});

test('same-version Windows delivery needs real files, detects tampering and reuses valid receipts only',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'tf-output-'));
  t.after(()=>rm(directory,{force:true,recursive:true}));
  const state={unityBootstrap:true,brownfield:{headCommitSha:'a'.repeat(40)}};
  const ctx={store:{directory},state,requirements:'提供 Windows 可执行文件',ac:new AbortController(),
    tracer:{registerArtifact(){},log(){}}};
  const hash=createHash('sha256').update('ok').digest('hex');
  let count=0;
  const build=async({parent,commit})=>{
    count++;
    const dir=path.join(parent,String(count));
    const win=path.join(dir,'Windows');
    await mkdir(path.join(win,'Game_Data'),{recursive:true});
    await assert.rejects(validatePlayer(win),/Game.exe/u);
    for(const file of ['Windows.zip','first-frame.png','Windows/Game.exe','Windows/UnityPlayer.dll','Windows/Game_Data/globalgamemanagers'])
      await writeFile(path.join(dir,file),'ok');
    await validatePlayer(win);
    return {dir,commit,exeSha256:hash,archiveSha256:hash,frameSha256:hash,smoke:'window-rendered',version:'test'};
  };
  await assert.rejects(verifyDelivery(ctx),/不匹配/u);
  await prepareDelivery(ctx,build);
  assert.match(await prepareDelivery(ctx,build),/Windows.zip/u);
  assert.equal(count,1);
  await writeFile(path.join(state.windowsPlayer.dir,'Windows.zip'),'bad');
  await assert.rejects(verifyDelivery(ctx),/已变化/u);
  await prepareDelivery(ctx,build);
  assert.equal(count,2);
  state.brownfield.headCommitSha='b'.repeat(40);
  await assert.rejects(verifyDelivery(ctx),/不匹配/u);
  await prepareDelivery(ctx,build);
  assert.equal(count,3);
  assert.ok(!(await verifyDelivery(ctx)).includes(directory));
});
test('Unity import pins YAML once and keeps other inputs strict',async t=>{
  const {reconcileImportedAssets,verifySnapshot}=await import('../lib/runtime/unity-candidate.mjs');
  const root=await mkdtemp(path.join(os.tmpdir(),'tf-import-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const dir of ['Assets','Packages','ProjectSettings']) await mkdir(path.join(root,dir));
  const file='Assets/Default.mat', target=path.join(root,file);
  const original=Buffer.from('%YAML 1.1\nold'), imported=Buffer.from('%YAML 1.1\nnew');
  const files=new Map([[file,original]]);
  await writeFile(target,imported);
  const {checkedFiles,normalizedAssets}=await reconcileImportedAssets(root,files);
  const digest=b=>createHash('sha256').update(b).digest('hex');
  assert.deepEqual(normalizedAssets,[{file,before:digest(original),after:digest(imported)}]);
  assert.deepEqual(await checkBuildInputs(root,files),normalizedAssets);
  await verifySnapshot(root,checkedFiles);
  await assert.rejects(verifySnapshot(root,files),/Default.mat/u);
  await writeFile(target,original);
  await assert.rejects(verifySnapshot(root,checkedFiles),/Default.mat/u);
  for(const name of ['Assets/A.cs','Assets/A.asmdef','Assets/A.shader','Packages/manifest.json','ProjectSettings/ProjectVersion.txt','Assets/B.mat']){
    const input=new Map([[name,name.endsWith('.mat')?Buffer.from('binary'):original]]);
    await writeFile(path.join(root,name),imported);
    await assert.rejects(verifySnapshot(root,(await reconcileImportedAssets(root,input)).checkedFiles));
    await assert.rejects(checkBuildInputs(root,input));
  }
  for(const data of ['','bad',Buffer.from([...imported,255])]){
    await writeFile(target,data);
    await assert.rejects(reconcileImportedAssets(root,files));
    await assert.rejects(checkBuildInputs(root,files));
  }
});

test('Unity import rejects linked assets',async t=>{
  const {symlink}=await import('node:fs/promises');
  const {reconcileImportedAssets}=await import('../lib/runtime/unity-candidate.mjs');
  const root=await mkdtemp(path.join(os.tmpdir(),'tf-link-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'real'));
  await writeFile(path.join(root,'real/A.mat'),'%YAML new');
  await symlink(path.join(root,'real'),path.join(root,'Assets'),'junction');
  const files=new Map([['Assets/A.mat',Buffer.from('%YAML old')]]);
  await assert.rejects(reconcileImportedAssets(root,files));
  await assert.rejects(checkBuildInputs(root,files));
});

test('Windows player build defers to release only when review node is enabled and attaches artifacts to release',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'tf-defer-'));
  t.after(()=>rm(directory,{force:true,recursive:true}));
  const baseCtx={store:{directory},state:{unityBootstrap:true,brownfield:{headCommitSha:'c'.repeat(40)}},
    requirements:'交付 Windows x64 独立程序',ac:new AbortController()};
  assert.equal(shouldDeferWindowsDelivery({...baseCtx,graph:{nodes:[{id:'api_test',enabled:true},{id:'review',enabled:true}]}}),true);
  assert.equal(shouldDeferWindowsDelivery({...baseCtx,graph:{nodes:[{id:'api_test',enabled:true},{id:'review',enabled:false}]}}),false);
  assert.equal(shouldDeferWindowsDelivery(baseCtx),false);
  const hash=createHash('sha256').update('ok').digest('hex');
  const logged=[], registered=[];
  const ctx={...baseCtx,tracer:{log:(nodeId,level,cat,msg)=>logged.push({nodeId,cat,msg}),registerArtifact:a=>registered.push(a)}};
  const build=async({parent,commit,onProgress})=>{
    onProgress('building');
    const dir=path.join(parent,'rel');
    await mkdir(path.join(dir,'Windows','Game_Data'),{recursive:true});
    for(const file of ['Windows.zip','first-frame.png','Windows/Game.exe','Windows/UnityPlayer.dll','Windows/Game_Data/globalgamemanagers'])
      await writeFile(path.join(dir,file),'ok');
    return {dir,commit,exeSha256:hash,archiveSha256:hash,frameSha256:hash,smoke:'window-rendered',version:'6000.6.5f1'};
  };
  await prepareDelivery(ctx,build,{nodeId:'release'});
  assert.equal(logged[0].nodeId,'release');
  assert.equal(registered[0].nodeId,'release');
});

test('resolveBuildScenes selects real candidate scenes when EditorBuildSettings only enables template SampleScene', () => {
  const sampleOnlyYaml = Buffer.from([
    '%YAML 1.1',
    'EditorBuildSettings:',
    '  m_Scenes:',
    '  - enabled: 1',
    '    path: Assets/Scenes/SampleScene.unity',
    '    guid: 99c9720ab356a0642a771bea13969a05',
  ].join('\n'));
  assert.deepEqual(parseEnabledBuildScenes(sampleOnlyYaml), ['Assets/Scenes/SampleScene.unity']);

  const candidateFiles = new Map([
    ['ProjectSettings/EditorBuildSettings.asset', sampleOnlyYaml],
    ['Assets/Scenes/SampleScene.unity', Buffer.from('sample')],
    ['Assets/Scenes/NeonDistrict.unity', Buffer.from('game')],
    ['Assets/ExternalAssets/Demo/Demo.unity', Buffer.from('ext')],
    ['Assets/Tests/PlayMode/Test.unity', Buffer.from('test')],
  ]);
  assert.deepEqual(resolveBuildScenes(candidateFiles), ['Assets/Scenes/NeonDistrict.unity']);

  const configuredYaml = Buffer.from([
    '%YAML 1.1',
    'EditorBuildSettings:',
    '  m_Scenes:',
    '  - enabled: 1',
    '    path: Assets/Scenes/CustomEntry.unity',
    '    guid: 1234',
  ].join('\n'));
  const configuredFiles = new Map([
    ['ProjectSettings/EditorBuildSettings.asset', configuredYaml],
    ['Assets/Scenes/CustomEntry.unity', Buffer.from('entry')],
    ['Assets/Scenes/Other.unity', Buffer.from('other')],
  ]);
  assert.equal(resolveBuildScenes(configuredFiles), null);

  const sampleOnlyFiles = new Map([
    ['ProjectSettings/EditorBuildSettings.asset', sampleOnlyYaml],
    ['Assets/Scenes/SampleScene.unity', Buffer.from('sample')],
  ]);
  assert.equal(resolveBuildScenes(sampleOnlyFiles), null);
});
