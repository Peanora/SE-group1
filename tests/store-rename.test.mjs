import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { replaceFileAtomically } from '../lib/core/store.mjs';
async function files(t) {
  const root=await mkdtemp(path.join(os.tmpdir(),'atomic-store-')),source=path.join(root,'new.tmp'),target=path.join(root,'project.json');
  await writeFile(source,'new');await writeFile(target,'old');t.after(async()=>{assert.equal(path.dirname(root),path.resolve(os.tmpdir()));await rm(root,{recursive:true,force:true})});return{source,target};
}
test('temporary Windows sharing error retains old bytes until the atomic rename succeeds',async t=>{
  const { source, target } = await files(t);
  const transient = ['EPERM', 'EBUSY'];
  let calls = 0;
  await replaceFileAtomically(source, target, { platform: 'win32', renameFile: async (staged, published) => {
    assert.equal(staged, source);
    assert.equal(published, target);
    assert.equal(await readFile(staged, 'utf8'), 'new');
    assert.equal(await readFile(published, 'utf8'), 'old');
    const code = transient[calls++];
    if (code) throw Object.assign(new Error('sharing'), { code });
    await rename(staged, published);
  } });
  assert.equal(calls, 3);
  assert.equal(await readFile(target, 'utf8'), 'new');
  await assert.rejects(readFile(source), { code: 'ENOENT' });
});
test('permanent sharing failure remains visible and preserves both files',async t=>{
  const {source,target}=await files(t),error=Object.assign(new Error('denied'),{code:'EACCES'});let calls=0;
  await assert.rejects(replaceFileAtomically(source,target,{platform:'win32',renameFile:async()=>{calls++;throw error}}),value=>value===error);assert.ok(calls>1&&calls<=5);assert.equal(await readFile(source,'utf8'),'new');assert.equal(await readFile(target,'utf8'),'old');
});
test('unrelated errors and other platforms fail immediately',async t=>{
  const {source,target}=await files(t);for(const [platform,code]of[['win32','ENOENT'],['linux','EPERM']]){let calls=0;await assert.rejects(replaceFileAtomically(source,target,{platform,renameFile:async()=>{calls++;throw Object.assign(new Error('failure'),{code})}}),{code});assert.equal(calls,1)}
});
test('a terminal report can publish after the deadline, but has no sharing retries then', async t => {
  const { source, target } = await files(t);
  const deadlineAt = Date.now() - 1;
  const fault = Object.assign(new Error('sharing'), { code: 'EBUSY' });
  let calls = 0;
  await assert.rejects(replaceFileAtomically(source, target, { platform: 'win32', deadlineAt, renameFile: async () => {
    calls++;
    throw fault;
  } }), error => error === fault);
  assert.equal(calls, 1);
  assert.equal(await readFile(target, 'utf8'), 'old');
  assert.equal(await readFile(source, 'utf8'), 'new');
  await replaceFileAtomically(source, target, { platform: 'win32', deadlineAt });
  assert.equal(await readFile(target, 'utf8'), 'new');
});
