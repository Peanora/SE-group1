import { readdir, readFile } from 'node:fs/promises';
import { atomicWrite, info, safeFile } from './verify-stage-sync.mjs';

export async function publishVisualQa(source,target,unchanged=new Set()) {
  const queue = ['visual-qa'];
  let count = 0, bytes = 0;
  if (!await info(await safeFile(source,queue[0]))) return 0;
  for (const dir of queue) {
    const items = await readdir(await safeFile(source,dir),{withFileTypes:true});
    for (const item of items) {
      const name = dir+'/'+item.name;
      const src = await safeFile(source,name);
      if (item.isDirectory()) {
        if (queue.length >= 512) throw Error('visual-qa directory limit');
        queue.push(name);
        continue;
      }
      if (!item.isFile() || unchanged.has(name) || !/\.(png|jpe?g|webp|json|txt|log)$/iu.test(name)) continue;
      const stat = await info(src);
      bytes += stat.size;
      if (stat.nlink !== 1 || ++count > 256 || bytes > 64*1024*1024) throw Error('Unsafe or oversized visual-qa: '+name);
      await atomicWrite(await safeFile(target,name),await readFile(src));
    }
  }
  return count;
}
