import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {initHistory,changeHistory,rememberFolder} from '../desktop/session-history.mjs';

test('migrates known folders once, normalizes duplicates and reopens only remembered directories',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'tf-history-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const prefs=initHistory({folders:{first:dir,second:dir+path.sep}});
  assert.deepEqual(prefs.recentFolders,[dir]);
  await changeHistory(prefs,'_new','useRecent',{path:dir});
  assert.equal(prefs.folders._new,dir);
  await changeHistory(prefs,'_new','detach');
  assert.deepEqual(prefs.recentFolders,[dir]);
  await changeHistory(prefs,'first','forgetRecent',{path:dir});
  assert.deepEqual(initHistory(JSON.parse(JSON.stringify(prefs))).recentFolders,[]);
  assert.equal(prefs.folders.first,dir);
  await assert.rejects(changeHistory(prefs,'first','useRecent',{path:os.tmpdir()}),/记录/u);
  const file=path.join(dir,'file');
  await writeFile(file,'not a folder');
  rememberFolder(prefs,file);
  await assert.rejects(changeHistory(prefs,'first','useRecent',{path:file}),/目录/u);
  assert.equal(prefs.folders.first,dir);
  for(let i=0;i<25;i++) rememberFolder(prefs,path.join(dir,String(i)));
  assert.equal(prefs.recentFolders.length,20);
  rememberFolder(prefs,dir);
  assert.equal(prefs.recentFolders[0],dir);
});

test('deleting an active chat is refused, trash survives restart and restore keeps folder binding',async()=>{
  const prefs=initHistory({folders:{one:os.tmpdir()},selected:'one',pinned:['one','two']});
  await assert.rejects(changeHistory(prefs,'one','trashSession',{},async()=>true),/运行/u);
  assert.equal(prefs.selected,'one');
  await changeHistory(prefs,'one','trashSession',{},async()=>false);
  const loaded=initHistory(JSON.parse(JSON.stringify(prefs)));
  assert.deepEqual(loaded.trashed,['one']);
  assert.equal(loaded.selected,undefined);
  assert.deepEqual(loaded.pinned,['two']);
  await changeHistory(loaded,'one','restoreSession');
  assert.deepEqual(loaded.trashed,[]);
  assert.equal(loaded.folders.one,os.tmpdir());
});
