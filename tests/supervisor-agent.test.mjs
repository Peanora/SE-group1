import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { directRepair } from '../lib/agentic/workflow/director.mjs';
import { runSupervisorAgent, supervisorPlanner } from '../lib/agentic/workflow/supervisor-agent.mjs';

async function fixture(t) {
  const repo=await mkdtemp(path.join(os.tmpdir(),'tf-observe-'));
  t.after(()=>rm(repo,{recursive:true,force:true,maxRetries:4}));
  const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',windowsHide:true}).trim();
  git('init','-q');
  await writeFile(path.join(repo,'contract.md'),'projection = floor');
  await writeFile(path.join(repo,'.env'),'private-token');
  await writeFile(path.join(repo,'math.mjs'),'export const project = Math.trunc;');
  git('add','-f','.');
  git('-c','user.name=QA','-c','user.email=test@local.invalid','commit','-qm','baseline');
  await writeFile(path.join(repo,'math.mjs'),'export const project = Math.floor;');
  return {worktreePath:repo,headCommitSha:git('rev-parse','HEAD')};
}

test('director observes a frozen repo, disproves a hypothesis in isolation and hands off a revised plan',{skip:process.env.TASKFLOW_TEST_REAL_SANDBOX!=='1'},async t=>{
  const brownfield=await fixture(t);
  let round=0;
  const replies=input=>{
    assert.doesNotMatch(JSON.stringify(input),/private-token/);
    round++;
    if(round===1) return {plan:'check contract',tools:[{name:'list'},{name:'read',file:'.env'},{name:'search',text:'projection'}]};
    if(round===2){
      assert.match(JSON.stringify(input.observations),/projection = floor/);
      return {tools:[{name:'read',file:'math.mjs'}]};
    }
    if(round===3){
      assert.match(JSON.stringify(input.observations),/Math.trunc/);
      return {tools:[{name:'experiment',cases:[{file:'math.mjs',name:'project',argsJson:'[-1.2]',expectedJson:'-2',error:''}]}]};
    }
    assert.match(JSON.stringify(input.observations),/mismatch/);
    return {action:'repair',plan:'fix negative projection',reason:'negative counterexample',instruction:'floor instead of trunc'};
  };
  const ctx={state:{brownfield},graph:{},requirements:'implement contract',ac:new AbortController(),
    tracer:{log(){},registerArtifact(){}},guardedResolveLlm:()=>({chat:async({messages})=>({
      content:JSON.stringify(replies(JSON.parse(messages[1].content)))})})};
  const plan={targetNodeId:'coding'};
  await directRepair(ctx,'api_test',plan,Error('unexpected result'));
  assert.equal(round,4);
  assert.equal(ctx.state.supervisorMemory.plan,'fix negative projection');
  assert.match(plan.instruction,/floor instead/);
  assert.equal(ctx.state.brownfield.testResult,undefined);
});

test('unavailable tools and repeated queries cannot cause an unbounded replay',async()=>{
  for(const name of ['shell','environment']){
    let calls=0;
    const ctx={state:{},ac:new AbortController(),tracer:{log(){}}};
    const llm={chat:async()=>{calls++;return {content:JSON.stringify({tools:[{name}]})};}};
    await assert.rejects(runSupervisorAgent(ctx,{llm,revision:{}}),/有效操作/);
    assert.equal(calls,name==='shell'?1:2);
  }
});

test('planning searches the fixed version before creating tasks and keeps the existing plan contract',async t=>{
  const bf=await fixture(t);
  const ctx={run:{dispatchPolicy:'supervisor-v1'},state:{},tracer:{log(){}},ac:new AbortController(),
    graph:{targetRepoPath:bf.worktreePath,sourceCommit:bf.headCommitSha}};
  let count=0;
  const llm=supervisorPlanner(ctx,{chat:async({messages})=>{
    count++;
    if(count===1) return {content:JSON.stringify({tools:[{name:'list'},{name:'read',file:'math.mjs'}]})};
    assert.match(messages.at(-1).content,/Math.trunc/);
    assert.doesNotMatch(messages.at(-1).content,/private-token|Math.floor/);
    return {content:JSON.stringify({tasks:[{id:'T1',owner:'dev',writePaths:['math.mjs']}]})};
  }});
  const result=await llm.chat({purpose:'pm_task_plan',messages:[{role:'system',content:'return plan'}]});
  assert.equal(JSON.parse(result.content).tasks[0].id,'T1');
  assert.equal(count,2);
});

test('director can request a callback on completion without replacing independent verification',async()=>{
  const { superviseDelivery }=await import('../lib/agentic/workflow/director.mjs');
  const order=[];
  const ctx={state:{supervisorMemory:{observeAfter:['coding']}},graph:{},requirements:'verify changes',ac:new AbortController(),
    tracer:{log(){},registerArtifact(){},snapshot:()=>({coding:{summary:'two modules changed'}})},
    guardedResolveLlm:()=>({chat:async({messages})=>{
      const {memory,choices}=JSON.parse(messages[1].content);
      assert.equal(memory.outcomes.at(-1).summary,'two modules changed');
      assert.deepEqual(choices,['api_test']);
      order.push('revisit');
      return {content:JSON.stringify({action:'api_test',reason:'two modules changed',instruction:'exercise both'})};
    }})};
  await superviseDelivery(ctx,{pending:new Set(['coding','api_test','review','release'])},{
    before:()=>true,checkpoint:()=>true,execute:id=>order.push(id)});
  assert.deepEqual(order,['coding','revisit','api_test','review','release']);
  assert.equal(ctx.state.directorInstructions.api_test,'exercise both');
});

test('shared observations reach independent review from its pinned commit without leaking private or dirty files',async t=>{
  const {reviewTestSources}=await import('../lib/agentic/workflow/brownfield-nodes.mjs');
  const bf=await fixture(t);
  const state={brownfield:bf};
  const ctx={state,ac:new AbortController(),tracer:{log(){}}};
  let reads=0;
  const llm={chat:async()=>({content:JSON.stringify(reads++===0?
    {tools:[{name:'read',file:'contract.md'},{name:'read',file:'.env'},{name:'read',file:'math.mjs'}]}:
    {action:'planning',reason:'ready'})})};
  await runSupervisorAgent(ctx,{llm,revision:{commit:bf.headCommitSha,repoPath:bf.worktreePath}});
  const files=await reviewTestSources(bf,[],ctx.ac.signal,state.supervisorMemory);
  assert.deepEqual(files.map(f=>f.path).sort(),['contract.md','math.mjs']);
  assert.match(files.find(f=>f.path==='math.mjs').content,/Math.trunc/);
  assert.doesNotMatch(JSON.stringify(state.supervisorMemory),/private-token|Math.trunc/);
});

test('native reader admits approved text evidence regardless of extension and excludes unrequested files',async()=>{
  const {readerEvidence}=await import('../desktop/cli/native-coder.mjs');
  const files=new Map([['docs/contract.notes',Buffer.from('pinned evidence')],['private.md',Buffer.from('unapproved')],['blob',Buffer.from([0,1,2])]]);
  const text=readerEvidence(files,{messages:[]},[],['docs/contract.notes','blob']);
  assert.match(text,/pinned evidence/);
  assert.doesNotMatch(text,/unapproved|blob/);
});

test('a triage handoff needs fresh pinned evidence and cannot authorize edits or release',async t=>{
  const {investigateFailure}=await import('../lib/agentic/workflow/director.mjs');
  const brownfield=await fixture(t);
  for(const read of [false,true]){
    let turn=0;
    const ctx={state:{brownfield,review:{routing:'needs_triage',summary:'unknown contract',candidateCommit:brownfield.headCommitSha}},
      requirements:'check',ac:new AbortController(),graph:{},tracer:{log(){},registerArtifact(){}},
      guardedResolveLlm:()=>({chat:async({messages})=>{
        assert.deepEqual(JSON.parse(messages[1].content).choices,['review','hold']);
        return {content:JSON.stringify(read && !turn++ ? {tools:[{name:'read',file:'contract.md'}]} :
          {action:'review',reason:'independent check'})};
      }})};
    const error=Error('blocked');
    const assess=budget=>investigateFailure(ctx,'review',error,{postCoding:0},{postCoding:budget});
    assert.equal(assess(0),null);
    const plan=assess(2);
    assert.equal(plan?.targetNodeId,'review');
    const action=directRepair(ctx,'review',plan,error);
    if(read) await action;
    else await assert.rejects(action,/新增证据/);
    assert.equal(plan.targetNodeId,'review');
  }
});

test('reader keeps requested and mentioned documents across the expanded budget and enforces boundaries', async () => {
  const { readerEvidence } = await import('../desktop/cli/native-coder.mjs');
  const docs = ['docs/SPEC.md','docs/CONSTRAINTS.md','a.yaml','b.toml'];
  const files = new Map(docs.map(file => [file, Buffer.from('x'.repeat(8100))]));
  for (const file of ['.env','secrets.json','other.js','binary.md']) files.set(file, Buffer.from(file === 'binary.md' ? 'a\0b' : 'private'));
  const body = { messages: [docs.slice(1).join('\n')] };
  const rows = readerEvidence(files, body, [docs[0]]).split('\n').slice(1).map(line => JSON.parse(line));
  assert.deepEqual(rows.slice(0,4).map(row => row.path), docs);
  assert.ok(rows.slice(0,4).every(row => row.content.length === 8000 && row.truncated));
  const pinned = readerEvidence(files, body, [...files.keys()], [docs[0],'.env','secrets.json','binary.md']);
  assert.deepEqual(pinned.split('\n').slice(1).map(line => JSON.parse(line).path), [docs[0]]);
});

test('spec and design review share requirement documents without observations', async () => {
  const { executeBrownfieldNode } = await import('../lib/agentic/workflow/brownfield-nodes.mjs');
  const docs = ['docs/SPEC.md','docs/CONSTRAINTS.md'];
  const existingPaths = [...docs,'.env','dist/main.js','unused.md'];
  for (const node of ['spec','design_review']) {
    const requestedSources = node === 'design_review' ? ['contract.notes'] : [];
    const ctx = { requestedSources, requirements: existingPaths.slice(0,-1).join(' '), graph:{}, run:{}, tracer:{log(){}},
      state:{brownfield:{inspection:{existingPaths}},supervisorMemory:{sources:[]}},
      resolveLlm(role, paths) {
        assert.equal(role, node === 'spec' ? 'spec' : 'review');
        assert.deepEqual(paths, [...requestedSources, ...docs]);
        throw Error('captured evidence');
      } };
    await assert.rejects(executeBrownfieldNode(node, {}, ctx), /captured evidence/);
  }
});

test('review reads requirement documents from the pinned commit without observations', async t => {
  const { reviewTestSources } = await import('../lib/agentic/workflow/brownfield-nodes.mjs');
  const bf = await fixture(t);
  const files = await reviewTestSources(bf, [], undefined, {sources:[]}, 'see contract.md and .env');
  assert.deepEqual(files, [{path:'contract.md',content:'projection = floor'}]);
});

test('compact repository planning requires contracts and preserves standard planning', async () => {
  const { buildPmPlanMessages } = await import('../lib/agentic/prompts/planning.mjs');
  const options = { repository:{}, requirements:'add feature', spec:{} };
  const standard = buildPmPlanMessages(options);
  assert.deepEqual(buildPmPlanMessages({...options,compact:false}), standard);
  assert.match(standard[0].content, /delphi/iu);
  const compact = buildPmPlanMessages({...options,compact:true})[0].content;
  assert.doesNotMatch(compact, /delphi|estimate|storyPoints|hours/iu);
  assert.match(compact, /cross-module interface contracts/iu);
});

test('runSupervisorAgent delivers all parallel tool results when a batch exceeds 4 calls', async t => {
  const bf = await fixture(t);
  const ctx = { state: {}, ac: new AbortController(), tracer: { log() {} } };
  let turn = 0;
  let secondTurnObservations = [];
  const llm = {
    async chat({ messages }) {
      turn += 1;
      if (turn === 1) {
        return {
          content: JSON.stringify({
            plan: 'read 6 queries in parallel',
            tools: [
              { name: 'environment' },
              { name: 'list' },
              { name: 'read', file: 'contract.md', line: 1 },
              { name: 'read', file: 'math.mjs', line: 1 },
              { name: 'search', text: 'projection' },
              { name: 'search', text: 'Math' },
            ],
          }),
        };
      }
      secondTurnObservations = JSON.parse(messages[1].content).observations || [];
      return { content: JSON.stringify({ action: 'planning', reason: 'received all 6 observations' }) };
    },
  };
  await runSupervisorAgent(ctx, { llm, revision: { repoPath: bf.worktreePath, commit: bf.headCommitSha } });
  assert.equal(turn, 2);
  assert.equal(secondTurnObservations.length, 6);
  assert.equal(secondTurnObservations[0].call.name, 'environment');
  assert.equal(secondTurnObservations[2].call.file, 'contract.md');
});

test('observation tools expose only bounded summaries and never start an MCP server',async()=>{
  const {runSupervisorAgent}=await import('../lib/agentic/workflow/supervisor-agent.mjs');
  const ctx={state:{onboarding:{manifest:{mcpVerifiers:[{id:'viewer',token:'private-value'}]}},
    brownfield:{testResult:{commitSha:'h',stderr:'password=private-value'}}},ac:new AbortController(),tracer:{log(){}}};
  let turn=0;
  const llm={chat:async({messages})=>{
    if(!turn++) return {content:JSON.stringify({tools:[{name:'capabilities'},{name:'artifacts',bucket:'test'},{name:'mcp_inspect'}]})};
    const text=messages.at(-1).content;
    assert.match(text,/viewer/);
    assert.match(text,/current/);
    assert.match(text,/未授权工具/);
    assert.doesNotMatch(text,/private-value/);
    return {content:'{"action":"hold"}'};
  }};
  await runSupervisorAgent(ctx,{llm,revision:{commit:'h'}});
  assert.equal(turn,2);
});

test('runSupervisorAgent bounds outer tool turns for native agents and strips catalog on the final turn', async t => {
  const bf = await fixture(t);
  const ctx = { state: {}, ac: new AbortController(), tracer: { log() {} } };
  const prompts = [];
  let turn = 0;
  const llm = {
    nativeAgent: true,
    async chat({ messages }) {
      turn += 1;
      prompts.push(messages[0].content);
      if (turn === 1) return { content: JSON.stringify({ tools: [{ name: 'list' }] }) };
      if (turn === 2) return { content: JSON.stringify({ tools: [{ name: 'read', file: 'contract.md' }] }) };
      return { content: JSON.stringify({ action: 'planning', reason: 'done within budget' }) };
    },
  };
  const { answer } = await runSupervisorAgent(ctx, { llm, revision: { repoPath: bf.worktreePath, commit: bf.headCommitSha } });
  assert.equal(answer.action, 'planning');
  assert.equal(turn, 3);
  assert.match(prompts[0], /原生只读沙箱/u);
  assert.match(prompts[2], /严禁再返回 tools 字段/u);

  let extraTurn = 0;
  const runaway = {
    nativeAgent: true,
    async chat() {
      extraTurn += 1;
      return { content: JSON.stringify({ tools: [{ name: 'read', file: 'contract.md', line: extraTurn }] }) };
    },
  };
  await assert.rejects(
    runSupervisorAgent(ctx, { llm: runaway, revision: { repoPath: bf.worktreePath, commit: bf.headCommitSha }, maxToolTurns: 1 }),
    /主管查证已达上限/u,
  );
  assert.equal(extraTurn, 2);
});
