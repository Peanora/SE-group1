import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export async function snapshotRepo(t) {
  const worktreePath=await mkdtemp(path.join(tmpdir(),'tf-snapshot-test-'));
  t.after(()=>rm(worktreePath,{recursive:true,force:true,maxRetries:4}));
  const git=(input,...args)=>execFileSync('git',args,{cwd:worktreePath,input,windowsHide:true,encoding:'utf8'}).trim();
  git('','init','--bare','-q');
  function revision(files) {
    const entries=Object.entries(files).map(([file,data])=>
      '100644 blob '+git(data,'hash-object','-w','--stdin')+'\t'+file+'\n');
    const tree=git(entries.join(''),'mktree');
    return git('','-c','user.name=Test','-c','user.email=test@example.invalid','commit-tree',tree,'-m','fixture');
  }
  return {worktreePath,revision};
}
