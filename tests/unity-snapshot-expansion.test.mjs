import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir,mkdtemp,readFile,rm,symlink,writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { snapshotExcerpt } from '../lib/agentic/workflow/snapshot-evidence.mjs';
import { designSnapshot } from '../lib/agentic/workflow/brownfield-nodes.mjs';
import { publishVisualQa } from '../lib/runtime/visual-publisher.mjs';

test('tail fields, complete manifest and incremental windows',async()=>{
  const manifest='Packages/manifest.json';
  const ctx={graph:{},state:{verificationPaths:[manifest]},ac:new AbortController()};
  const snapshot=await designSnapshot(ctx,async()=>new Map([[manifest,Buffer.from('x'.repeat(21000))]]));
  assert.equal(JSON.parse(snapshot).files[0].content.length,21000);
  const bytes=Buffer.from('productName: Test\n'+'x'.repeat(120000)+'\nactiveInputHandler: 2');
  const settings=snapshotExcerpt('ProjectSettings/ProjectSettings.asset',bytes);
  assert.match(settings.content,/activeInputHandler: 2/u);
  const data=Buffer.from('x'.repeat(8000)+'second section');
  assert.match(snapshotExcerpt('file.cs',data,{round:1}).content,/second section/u);
  const largeCs=Buffer.from('a'.repeat(30000)+'\nprivate static void BuildSafehouseGarage() { /* garage */ }\n'+'b'.repeat(5000));
  const targeted=snapshotExcerpt('Assets/Scripts/World/NeonDistrictWorldBuilder.cs',largeCs,{round:0,detail:'需补充 BuildSafehouseGarage 相关实现',limit:24576});
  assert.match(targeted.content,/BuildSafehouseGarage/u);
  const reqCtx={graph:{},requestedSources:['Assets/Settings/DefaultVolumeProfile.asset'],state:{},ac:new AbortController()};
  const reqSnap=await designSnapshot(reqCtx,async()=>new Map([['Assets/Settings/DefaultVolumeProfile.asset',Buffer.from('v'.repeat(24000))]]));
  assert.equal(JSON.parse(reqSnap).files[0].truncated,false);
});

test('scene index includes roots and requested later blocks',()=>{
  const scene=Buffer.from(Array.from({length:100},(_,i)=>
    '--- !u!1 &'+i+'\nGameObject:\n  m_Name: Node'+i+'\n--- !u!4 &'+(200+i)+'\nTransform:\n  m_GameObject: {fileID: '+i+'}\n  m_Father: {fileID: 0}\n').join(''));
  const first=snapshotExcerpt('a.unity',scene);
  const next=snapshotExcerpt('a.unity',scene,{round:1,detail:'Node99'});
  assert.equal(first.summary.GameObjects,100);
  assert.ok(first.summary.rootNames.includes('Node99'));
  assert.notEqual(first.evidenceHash,next.evidenceHash);
  assert.match(next.content,/Node99/u);
});

test('authorized external evidence and recursive visual publication reject junctions',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'wave1-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source'),target=path.join(root,'target');
  const mount='Assets/ExternalAssets';
  const name='visual-qa/player/shot.png';
  await mkdir(path.join(source,'visual-qa/player'),{recursive:true});
  await writeFile(path.join(source,name),'shot');
  await publishVisualQa(source,target);
  assert.equal(await readFile(path.join(target,name),'utf8'),'shot');
  await writeFile(path.join(source,'item.json'),'{}');
  const ctx={graph:{},state:{evidenceMounts:[{source,mount,readOnly:true}]},ac:new AbortController(),requirements:mount+'/item.json'};
  const file=JSON.parse(await designSnapshot(ctx)).files[0];
  assert.equal(file.source,'external_catalog');
  assert.equal(file.sha256.length,64);
  await symlink(target,path.join(source,'visual-qa/out'),'junction');
  await assert.rejects(publishVisualQa(source,target),/Unsafe/u);
  for (const rel of ['../other','visual-qa/out/x','missing.json']) {
    await assert.rejects(designSnapshot({...ctx,requestedSources:[mount+'/'+rel]}),{code:'platform_evidence_gap'});
  }
  await assert.rejects(designSnapshot({...ctx,state:{},requestedSources:[mount+'/item.json']}),{code:'platform_evidence_gap'});
});
