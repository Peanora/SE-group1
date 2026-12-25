import {provisionWorktree} from '../lib/runtime/git-worktree.mjs';
import {generatePmTaskPlan} from '../lib/agentic/planning.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm,readFile,writeFile,mkdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {assessTaskDifficulty} from '../lib/agentic/workflow/task-difficulty.mjs';
import {assessAutoMilestonePolicy,buildAutoMilestonePlanningPromptNote,executeMilestoneWithAutoRepair,selectReworkTasks} from '../lib/agentic/workflow/auto-milestone.mjs';
import {buildSpecMessages} from '../lib/agentic/prompts/spec.mjs';
import {buildPmPlanMessages} from '../lib/agentic/prompts/planning.mjs';
import {buildDesignReviewMessages} from '../lib/agentic/prompts/design-review.mjs';
import {unityDomainPack} from '../lib/agentic/workflow/domain-packs/unity.mjs';
import {runLayeredBrownfieldCoding} from '../lib/agentic/parallel-coder.mjs';
import {buildWorkerRequirements,runBrownfieldDeliveryStep} from '../lib/agentic/brownfield.mjs';

const repositoryProfile = {engine:'unity',productKind:'interactive_game'};
const prototype = {repositoryProfile,requirements:'Unity 2×2 jump prototype'.padEnd(250,'x'),spec:{requirements:[1,2,3,4,5]}};

async function classify(difficulty) {
  const calls = [], receipts = [];
  const llm = {chat:async request=>{
    calls.push(request);
    const row = {difficulty,recommendedExecutionMode:difficulty==='simple'?'single_dev':'multi_dev',
      rationale:'scope',signals:['game'],estimatedTasks:difficulty==='simple'?1:5};
    return {content:JSON.stringify(row),receipt:{id:1}};
  }};
  const result = await assessTaskDifficulty({...prototype,llm,onReceipt:r=>receipts.push(r)});
  assert.deepEqual(calls.map(c=>c.purpose),['difficulty_classification']);
  assert.equal(calls[0].maxOutputTokens,300);
  assert.deepEqual(receipts,[{id:1}]);
  return result;
}

test('simple classification overrides large scope and slims all three prompts',async()=>{
  const taskDifficulty = await classify('simple');
  const autoMilestone = assessAutoMilestonePolicy({requirements:'multi-module',taskDifficulty});
  assert.equal(autoMilestone.enabled,false);
  assert.equal(autoMilestone.recommendedExecutionMode,'single_dev');
  assert.equal(autoMilestone.maxTasksTotal,4);
  const input = {taskDifficulty,autoMilestone,requirements:'jump',spec:{requirements:[]},repository:{existingPaths:[]},taskPlan:{tasks:[]}};
  for (const build of [buildSpecMessages,buildPmPlanMessages,buildDesignReviewMessages]) {
    const prompt = build(input)[0].content;
    assert.match(prompt,/1500–3000/u);
    assert.doesNotMatch(prompt,/LARGE-PROJECT AUTO-MILESTONE/u);
  }
  assert.match(buildPmPlanMessages(input)[0].content,/executionMode: single_dev/u);
});

test('complex classification requests parallel vertical milestones',async()=>{
  const taskDifficulty = await classify('complex');
  const policy = assessAutoMilestonePolicy({...prototype,taskDifficulty});
  assert.equal(policy.enabled,true);
  assert.equal(policy.recommendedExecutionMode,'multi_dev');
  assert.match(buildAutoMilestonePlanningPromptNote(policy),/vertical_first[^]*M1\.\.Mn/u);
});

test('short game remains simple on unavailable, broken or malformed model',async()=>{
  for (const llm of [null,{chat:async()=>({content:'{'})},{chat:async()=>{throw Error('offline');}}]) {
    assert.equal((await assessTaskDifficulty({...prototype,llm})).difficulty,'simple');
  }
  assert.equal(assessAutoMilestonePolicy(prototype).enabled,false);
  const enterprise = {...prototype,requirements:'Unity V1 economy, factions, 7 UI terminals, save migration'};
  assert.equal((await assessTaskDifficulty(enterprise)).difficulty,'complex');
});

const tasks = ['TinyJumpGame','TinyJumpArtPlayMode'].map((name,i)=>({
  id:'TASK-00'+(i+1),title:name,owner:name,dependsOn:[],writePaths:['Assets/TinyJump/Runtime/'+name+'.cs'],
}));

test('repair matches exact paths and basenames only with an integrated head',()=>{
  const error = tasks[0].writePaths[0]+'(15,9): error CS0619';
  assert.deepEqual(selectReworkTasks(tasks,error,'abc'),[tasks[0]]);
  assert.deepEqual(selectReworkTasks(tasks,'TinyJumpArtPlayMode.cs','abc'),[tasks[1]]);
  assert.equal(selectReworkTasks(tasks,'unknown.cs','abc'),tasks);
  assert.equal(selectReworkTasks(tasks,error,null),tasks);
});

test('Unity guidance prevents obsolete API use',()=>{
  assert.match(unityDomainPack.diagnosisHints().join('\n'),/GetInstanceID\(\).*CS0619.*6000\.6.*GetEntityId\(\)/u);
});

async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(),'tf-r-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:4}));
  const git = (...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  git('init','-q');
  await writeFile(path.join(root,'.gitignore'),'trees/\ncache/\nLibrary/\n');
  await mkdir(path.join(root,'ProjectSettings'));
  await mkdir(path.join(root,'Packages'));
  await writeFile(path.join(root,'ProjectSettings/ProjectVersion.txt'),'m_EditorVersion: 6000.6.0f1');
  await writeFile(path.join(root,'Packages/packages-lock.json'),'{}');
  await writeFile(path.join(root,'test.mjs'),"import fs from 'node:fs'; fs.mkdirSync('Library/Artifacts',{recursive:true}); fs.writeFileSync('Library/Artifacts/ok','ok');");
  git('add','.');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base');
  return {repoPath:root,worktreesRoot:path.join(root,'trees'),verifyCommand:'node test.mjs',requirements:'fix jump'};
}

const noop = {changes:[],content:'checked scope',receipt:{commands:3}};
const fix = {changes:[{path:'game.mjs',content:'export const fixed=true;'}],content:'fixed'};
const cards = tasks.map((t,i)=>({...t,writePaths:[i?'art.mjs':'game.mjs']}));

test('serial cache seeds parallel repair and unchanged sibling does not block integration',async t=>{
  const options = await workspace(t);
  const prior = process.env.TASKFLOW_UNITY_CACHE_ROOT;
  t.after(()=>{if (prior===undefined) delete process.env.TASKFLOW_UNITY_CACHE_ROOT; else process.env.TASKFLOW_UNITY_CACHE_ROOT=prior;});
  process.env.TASKFLOW_UNITY_CACHE_ROOT = path.join(options.repoPath,'cache');
  const cold = await runBrownfieldDeliveryStep({...options,runId:'cold',allowedWritePaths:['game.mjs'],llm:{nativeAgent:true,chat:async()=>({...fix,changes:[{path:'game.mjs',content:'export const fixed=false;'}]})}});
  assert.equal(cold.testResult.unityCache.saved,true,cold.testResult.stderr);
  const integrated = await provisionWorktree({...options,runId:'candidate',startPoint:cold.headCommitSha});
  assert.notEqual(integrated.worktreePath,cold.worktreePath);
  const result = await runLayeredBrownfieldCoding({...options,runId:'warm',isRepairPass:true,tasks:cards,
    existingIntegrationWt:integrated,startPoint:cold.headCommitSha,
    llmForRole:(_,task)=>({nativeAgent:true,chat:async()=>task.id==='TASK-001'?fix:noop})});
  assert.equal(result.ok,true,JSON.stringify(result.parallelSummary));
  assert.deepEqual(result.testResult.unityCache,{...cold.testResult.unityCache,seeded:true});
  assert.equal(await readFile(path.join(result.worktreePath,'game.mjs'),'utf8'),fix.changes[0].content);
  const sibling = result.parallelSummary.workers.find(w=>w.taskId==='TASK-002');
  assert.equal(sibling.status,'unchanged_ok');
  assert.equal(sibling.skipped,true);
});

test('all unchanged repair workers fail as a batch',async t=>{
  const options = await workspace(t);
  const result = await runLayeredBrownfieldCoding({...options,runId:'none',isRepairPass:true,tasks:cards,
    llmForRole:()=>({nativeAgent:true,chat:async()=>noop})});
  assert.equal(result.ok,false);
  assert.match(result.summary,/均未产生变更/u);
  assert.equal(result.checkpoint,null);
});

test('M1 re-dispatch starts from integrated candidate and sends only the compiler failure owner',async t=>{
  const {repoPath} = await workspace(t);
  const seen = [];
  const out = await executeMilestoneWithAutoRepair({
    ctx:{state:{}},milestone:{id:'M1',index:1,tasks},total:2,currentHead:'source',
    integrationWt:{worktreePath:repoPath},
    runPass:async ({tasks:batch,startPoint})=>{
      seen.push([startPoint,batch.map(task=>task.id)]);
      if (seen.length===1) return {ok:false,headCommitSha:'integrated',
        testResult:{stderr:'compile failed',stdout:'Assets/TinyJump/Runtime/TinyJumpGame.cs(8,6): error CS0619'}};
      return {ok:true,headCommitSha:'fixed',testResult:{ok:true}};
    },
  });
  assert.deepEqual(seen,[['source',['TASK-001','TASK-002']],['integrated',['TASK-001']]]);
  assert.equal(out.summaryRow.ok,true);
});

test('first-pass native worker with no edits still fails',async t=>{
  const options = await workspace(t);
  const result = await runLayeredBrownfieldCoding({...options,runId:'first',failFast:false,tasks:cards.slice(0,1),
    llmForRole:()=>({nativeAgent:true,chat:async()=>noop})});
  assert.equal(result.ok,false);
  assert.equal(result.parallelSummary.workers[0].status,'failed');
});

test('repository planner retains one worker for simple scope and ordered milestones for complex scope',async()=>{
  const input = {requirements:'jump',spec:{title:'jump',requirements:[{id:'REQ-001',title:'jump'}]},repository:{existingPaths:[]}};
  for (const difficulty of ['simple','complex']) {
    const taskDifficulty = {difficulty};
    const autoMilestone = assessAutoMilestonePolicy({taskDifficulty});
    const raw = cards.slice(0,difficulty==='simple'?1:2).map((task,i)=>({...task,requirementIds:['REQ-001'],milestone:'M'+(i+1)}));
    const plan = await generatePmTaskPlan({...input,taskDifficulty,autoMilestone,
      llm:{chat:async()=>({content:JSON.stringify({tasks:raw})})}});
    assert.equal(plan.executionMode,difficulty==='simple'?'single_dev':'layered');
    if (difficulty==='complex') {
      assert.equal(plan.planningStrategy,'vertical_first');
      assert.deepEqual(plan.tasks.map(task=>task.milestone),['M1','M2']);
    }
  }
});

test('buildWorkerRequirements pins rework and human feedback verbatim ahead of compacted long requirements',()=>{
  const base = Array.from({length:260},(_,i)=>`- 规则 ${i+1}：系统必须保持完整可追踪并与主模块契约一致，禁止省略核心字段和验证逻辑。`).join('\n');
  const directive = '请仅修改 Assets/Neon/Character/ThirdPersonMotor.cs 第 25 行 RunWeight 与第 131 行清理逻辑。';
  const combined = `${base}\n\n## 人工补充指令\n${directive}\n\n## 主管交接\n保持 132/132 EditMode 通过`;
  assert.ok(combined.length > 9000);
  const result = buildWorkerRequirements(combined,{title:'角色移动',writePaths:['Assets/Neon/Character/ThirdPersonMotor.cs']});
  assert.ok(result.startsWith('## 人工补充指令\n'+directive));
  assert.match(result,/## 主管交接\n保持 132\/132 EditMode 通过/u);
});

test('buildWorkerRequirements pins ## 自动里程碑指令 verbatim and in-place milestone repair strips stale rework feedback and preserves pass-1 commit on team_blocked',async()=>{
  const base = Array.from({length:260},(_,i)=>`- 规则 ${i+1}：系统必须保持完整可追踪并与主模块契约一致，禁止省略核心字段和验证逻辑。`).join('\n');
  const stale = '旧提交 4159259 的过期错误：UiDirector.cs _atlas CS0103';
  const fresh = '自动里程碑 M1 集成后编译或核心测试未通过：\nAssets/Tests/PlayMode/M1WalkingSkeletonScn01PlayModeTests.cs(88): NullReferenceException';
  const pinned = buildWorkerRequirements(`${base}\n\n## 自动里程碑指令\n${fresh}`,{title:'UI总装',writePaths:['Assets/Scripts/UI/UiDirector.cs']});
  assert.match(pinned,/## 自动里程碑指令/u);
  assert.match(pinned,/NullReferenceException/u);

  const seenCalls = [];
  const out = await executeMilestoneWithAutoRepair({
    ctx:{state:{}},
    common:{requirements:`${base}\n\n## 主管自动返工\n${stale}`},
    milestone:{id:'M1',index:1,title:'M1',tasks:[{id:'TASK-003',writePaths:['Assets/Scripts/UI/UiDirector.cs','Assets/Tests/PlayMode/M1WalkingSkeletonScn01PlayModeTests.cs']}]},
    total:2,
    integrationWt:{worktreePath:process.cwd()},
    currentHead:'4159259',
    runPass:async opts=>{
      seenCalls.push({startPoint:opts.startPoint,requirements:opts.common.requirements,repairNote:opts.repairNote});
      if (seenCalls.length===1) {
        return {ok:false,headCommitSha:'f9a5443',checkpoint:{commitSha:'f9a5443'},diff:{changedFiles:['Assets/Scripts/UI/UiDirector.cs']},testResult:{ok:false,stderr:'Assets/Tests/PlayMode/M1WalkingSkeletonScn01PlayModeTests.cs(88): NullReferenceException'},receipts:[]};
      }
      throw Object.assign(new Error('自动里程碑 M1 阻塞：返工任务均未产生变更'),{code:'team_blocked'});
    },
  });
  assert.equal(seenCalls.length,2);
  assert.equal(seenCalls[1].startPoint,'f9a5443');
  assert.doesNotMatch(seenCalls[1].requirements,/旧提交 4159259/u);
  assert.match(seenCalls[1].repairNote,/NullReferenceException/u);
  assert.equal(out.head,'f9a5443');
  assert.equal(out.res.headCommitSha,'f9a5443');
  assert.equal(out.summaryRow.milestoneGateStatus,'blocked');
});
