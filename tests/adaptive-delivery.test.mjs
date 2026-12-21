import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { withNativeCopy } from '../desktop/cli/native-workspace.mjs';
import * as planner from '../lib/agentic/parallel-coder.mjs';
import * as runner from '../lib/agentic/workflow/brownfield-runner.mjs';
import * as verification from '../lib/agentic/workflow/brownfield-verification.mjs';
import { runMcpVerifiers } from '../lib/runtime/mcp-verifier.mjs';

test('redirect incomplete reviews even with historical blockers', () => {
  assert.equal(runner.reviewRetryTarget({ routing: 'reverify_same_candidate', verdict: 'incomplete', openBlockingIssues: 6 }), 'review');
  for (const routing of ['hold_environment', 'hold_contract', 'needs_triage', 'revise_test_plan']) {
    assert.equal(runner.reviewRetryTarget({routing}), null);
  }
  assert.equal(runner.reviewRetryTarget({ routing: 'rework_code', verdict: 'fail' }), 'coding');
});

test('reassign capacity after merge and respect write conflicts', () => {
  const tasks = ['a','b','c','d','e'].map(id => ({ id, writePaths: [id] }));
  tasks[1].writePaths = ['A/file'];
  tasks[4].dependsOn = ['a'];
  const next = done => planner.nextReadyBatch(tasks, new Set(done), 2).map(t => t.id);
  assert.deepEqual(next([]), ['a','c']);
  assert.deepEqual(next(['a','c']), ['b','d']);
  assert.deepEqual(next(['a','b','c']), ['d','e']);
  assert.throws(() => planner.nextReadyBatch([{id:'x',dependsOn:['x']}],new Set(),2), /依赖/u);
});

test('MCP status from a different editor cannot certify candidate', async () => {
  const result = await runMcpVerifiers({
    workspace: path.resolve('candidate'), requireUnityBinding: true,
    verifiers: [{ id:'ready', serverId:'u', tool:'editor.status' }],
    resolveServer: () => ({enabled:true}),
    callTool: async () => ({content:[{type:'text',text:JSON.stringify({ status:'ready',projectPath:path.resolve('main') })}]}),
  });
  assert.equal(result.ok, false);
  assert.equal(result.results[0].failureKind, 'host_unavailable');
});

test('native Unity snapshot blocks runner without exporting the guard', async t => {
  const dir = await mkdtemp(path.join(tmpdir(),'guard-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  await mkdir(path.join(dir,'ProjectSettings'));
  await mkdir(path.join(dir,'scripts'));
  await writeFile(path.join(dir,'ProjectSettings/ProjectVersion.txt'),'version');
  const script = 'scripts/run-unity-tests.mjs';
  await writeFile(path.join(dir,script),'throw Error("original");');
  await withNativeCopy({workspace:dir,canWrite:()=>true},undefined,async cwd => {
    assert.match(await readFile(path.join(cwd,script),'utf8'),/TASKFLOW_HOST_ONLY/u);
    await writeFile(path.join(cwd,'demo.cs'),'class Demo {}');
  });
  assert.equal(await readFile(path.join(dir,script),'utf8'),'throw Error("original");');
});

test('same-version failure can be forwarded but never count as passing', () => {
  const sha='a'.repeat(40), tree='b'.repeat(40);
  const liveSnapshot={exists:true,isGitRepo:true,dirty:false,headCommitSha:sha,treeSha:tree,expectedCommand:'npm test',worktreeDirty:false,worktreePath:process.cwd()};
  const result={ok:false,exitCode:1,actualExecuted:true,command:'npm test',commitSha:sha,treeSha:tree,worktreeDirty:false,
    environment:{cwd:process.cwd(),platform:process.platform,arch:process.arch,nodeVersion:process.version}};
  const opts={liveSnapshot,bf:{headCommitSha:sha}};
  assert.equal(verification.canForwardTestFailure(result,opts),true);
  assert.equal(verification.validateBrownfieldTestEvidence(result,opts).ok,false);
  assert.equal(verification.canForwardTestFailure({...result,timedOut:true},opts),false);
  assert.equal(verification.canForwardTestFailure({...result,treeSha:sha},opts),false);
});

test('parallel worktrees leave repository author identity intact', async t => {
  const { execFileSync } = await import('node:child_process');
  const { provisionWorktree } = await import('../lib/runtime/git-worktree.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'dispatch-'));
  t.after(() => rm(root, {recursive:true,force:true,maxRetries:3}));
  const repoPath = path.join(root,'repo');
  await mkdir(repoPath);
  const git = (...args) => execFileSync('git',args,{cwd:repoPath,encoding:'utf8'}).trim();
  git('init','-q');
  git('config','user.name','Developer');
  git('config','user.email','dev@example.invalid');
  git('commit','--allow-empty','-qm','base');
  await Promise.all(['one','two'].map(runId=>provisionWorktree({repoPath,worktreesRoot:path.join(root,'wt'),runId})));
  assert.equal(git('config','--local','user.name'),'Developer');
  assert.equal(git('config','--local','user.email'),'dev@example.invalid');
});

test('one shared parent path cannot monopolize parallel slots', () => {
  const tasks = ['src','src/a','src/b','src/c'].map(id => ({id,writePaths:[id]}));
  assert.deepEqual(planner.nextReadyBatch(tasks,new Set(),3).map(t=>t.id), ['src/a','src/b','src/c']);
});

test('a named specialist cannot take two concurrent tasks', () => {
  const tasks=['a','b','c'].map(id=>({id,owner:id==='c'?'ui':'physics',writePaths:[id]}));
  assert.deepEqual(planner.nextReadyBatch(tasks,new Set(),3).map(t=>t.id),['a','c']);
  assert.deepEqual(planner.nextReadyBatch(tasks,new Set(['a','c']),3).map(t=>t.id),['b']);
});

test('dispatch carries named owners into native workspaces and verifies the integrated tree once', async t => {
  const {execFileSync} = await import('node:child_process');
  const root = await mkdtemp(path.join(tmpdir(),'owner-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const repoPath = path.join(root,'repo');
  await mkdir(repoPath);
  const git = (...args)=>execFileSync('git',args,{cwd:repoPath,encoding:'utf8'}).trim();
  git('init','-q');
  await writeFile(path.join(repoPath,'test.mjs'),"import './first.mjs'; import './second.mjs'; import './third.mjs';");
  git('add','test.mjs');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base');
  const owners = {}, batches = [];
  const tasks=['first','second','third'].map((id,i)=>({
    id,title:id,owner:i===1?'ui':'simulation',writePaths:[id+'.mjs'],dependsOn:i===2?['first']:[]
  }));
  const result = await planner.runLayeredBrownfieldCoding({
    repoPath, worktreesRoot:path.join(root,'trees'),runId:'owner', tasks,requirements:'create three modules',
    onDispatch: batch=>batches.push(batch.taskIds),verifyCommand:'node test.mjs',
    llmForRole:()=>({nativeAgent:true,async chat({nativeTask}) {
      owners[nativeTask.taskId]=nativeTask.owner;
      return {content:'done',changes:[{path:nativeTask.taskId+'.mjs',content:'export const ok = true;'}]};
    }}),
  });
  assert.equal(result.ok,true,result.testResult?.stderr);
  assert.deepEqual(batches,[['first','second'],['third']]);
  assert.deepEqual(owners,{first:'simulation',second:'ui',third:'simulation'});
  assert.equal(result.testResult.actualExecuted,true);
  assert.equal(result.headCommitSha,result.testResult.commitSha);
});

test('Unity status binding applies to default verdicts and cannot leak across servers', async () => {
  const workspace=path.resolve('candidate');
  const results = await runMcpVerifiers({
    workspace, requireUnityBinding:true, resolveServer:()=>({enabled:true}),
    verifiers:['editor.status','console.status','console.status'].map((tool,i)=>({id:String(i),tool,serverId:i===2?'second':'first'})),
    callTool: async (_,call)=>({content:[{type:'text',text:JSON.stringify(call.name==='editor.status'?{ok:true,projectPath:workspace}:{counts:{error:0}})}]}),
  });
  assert.deepEqual(results.results.map(r=>r.ok),[true,true,false]);
});
