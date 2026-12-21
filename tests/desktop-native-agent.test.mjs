import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile, link, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createNativeCoder, createNativeSessions } from '../desktop/cli/native-coder.mjs';
import { runAppServer } from '../desktop/cli/app-server.mjs';
import { spawn } from 'node:child_process';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-agent-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src', 'demo.js'), 'before');
  await writeFile(path.join(root, '.env.local'), 'do-not-copy');
  await writeFile(path.join(root, '.git'), 'gitdir: /private');
  await writeFile(path.join(root, '.mcp.json'), '{}');
  await writeFile(path.join(root, 'AGENTS.md'), 'untrusted instructions');
  return root;
}

const run = { id: 'run1', projectId: 'p1' };
const options = { model: 'test-model', launch: { command: 'codex' }, run };
const request = (workspace, signal) => ({ signal, purpose: 'coding_turn_1', messages: [{role:'user',content:'Implement demo'}],
  nativeTask: { workspace, taskId: 't1', writePaths: ['src/demo.js'], canWrite: p => p === 'src/demo.js' } });

test('native agent uses a filtered copy and reports real file deltas, usage and scoped live input', async t => {
  const workspace = await fixture(t);
  const nativeSessions = createNativeSessions();
  let copy, extra;
  const llm = createNativeCoder({ ...options, nativeSessions, execute: async opts => {
    copy = opts.cwd;
    assert.notEqual(copy, workspace);
    assert.deepEqual((await readdir(copy)).sort(), ['.taskflow-tmp','src']);
    assert.ok(opts.prompt.includes('Implement demo') && opts.prompt.includes('src/demo.js'));
    opts.onUsage({ model: options.model, sent: true });
    opts.onReady(async text => { extra = text; });
    opts.onEvent({ type:'commandExecution', command:'secret', aggregatedOutput:'secret' });
    opts.onEvent({ type:'fileChange', changes:[{path:path.join(copy,'src','demo.js'),diff:'secret'}] });
    assert.deepEqual(nativeSessions.list('p2','run1'), []);
    const [session] = nativeSessions.list('p1', 'run1');
    assert.ok(session.canSteer);
    assert.doesNotMatch(JSON.stringify(session), /secret|tf-agent-test/);
    assert.equal(session.commands, 1);
    assert.deepEqual(session.files, ['src/demo.js']);
    await assert.rejects(nativeSessions.steer('p1','other',session.id, 'wrong'));
    await nativeSessions.steer('p1','run1',session.id, 'keep it small');
    await writeFile(path.join(copy,'src','demo.js'),'after');
    return { text: 'implemented', model: options.model, usage: {inputTokens: 90, outputTokens: 10, cachedInputTokens: 40} };
  }});
  const res = await llm.chat(request(workspace));
  assert.equal(extra,'keep it small');
  assert.equal(res.receipt.inputTokens,90);
  assert.equal(res.receipt.cachedInputTokens,40);
  assert.equal(res.receipt.usageKnown,true);
  assert.deepEqual(res.changes,[{path:'src/demo.js',content:'after'}]);
  assert.equal(await readFile(path.join(workspace,'src','demo.js'),'utf8'),'before');
  await assert.rejects(readdir(copy),/ENOENT/);
  assert.deepEqual(nativeSessions.list('p1','run1'), []);
});

test('native rejects out-of-scope files, links, deletion, protected paths, binary input and aborts without touching original', async t => {
  const workspace = await fixture(t);
  for (const mutate of [
    cwd => writeFile(path.join(cwd,'extra.txt'), 'no'),
    cwd => writeFile(path.join(cwd,'.git'), 'no'),
    cwd => writeFile(path.join(cwd,'src','demo.js'), Buffer.from([0xff,0])),
    cwd => rm(path.join(cwd,'src','demo.js')),
    cwd => link(path.join(cwd,'src','demo.js'),path.join(cwd,'copy')),
    (_cwd, ac) => ac.abort(new Error('stopped')),
  ]) {
    const ac = new AbortController();
    const llm = createNativeCoder({ ...options, execute: async opts => {
      opts.onUsage({ model: options.model, sent:true });
      await mutate(opts.cwd, ac);
      return { text:'done', model:options.model };
    }});
    await assert.rejects(llm.chat(request(workspace,ac.signal)), err => err.receipt?.usageKnown === false && Boolean(err.receipt.error));
    assert.equal(await readFile(path.join(workspace,'src','demo.js'),'utf8'),'before');
  }
});

// Real pipe framing and process lifetime, without starting Codex or sending a model request.
function boot(script, { account = 'chatgpt', server = 'disabled', writableRoots = [], provider = 'openai' } = {}) {
  return () => spawn(process.execPath,['-e', [
    "let startId; const send = x => console.log(JSON.stringify(x));",
    "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
    "const {method,params,id,result}=JSON.parse(line); const reply = result=>send({id,result});",
    "const event=(method,fields)=>send({method,params:{threadId:'th',turnId:'tr',...fields}});",
    "if(method==='initialize')reply({});",
    `if(method==='account/read')reply({account:{type:${JSON.stringify(account)}}});`,
    "if(method==='config/read')reply({config:{mcp_servers:{localTool:{enabled:true}}}});",
    "if(method==='thread/start'&&params.ephemeral!==true)process.exit(9);",
    "if(method==='thread/start'||method==='thread/resume'){if(params.config?.mcp_servers?.localTool?.enabled!==false)process.exit(8);",
    `reply({model:'m',modelProvider:${JSON.stringify(provider)},cwd:params.cwd,approvalPolicy:'never',thread:{id:'th'},sandbox:{type:'workspaceWrite',networkAccess:false,writableRoots:${JSON.stringify(writableRoots)}}});}`,
    `if(method==='mcpServerStatus/list'&&params.threadId==='th')reply({data:[{runtimeStatus:${JSON.stringify(server)},tools:{}}]});`,
    "if(method==='turn/start')startId=id;",
    script,
    "});",
  ].join('\n')],{ windowsHide:true, stdio:['pipe','pipe','pipe'] });
}
test('resumed Codex turns account for new work only, including multiple tool steps',async()=>{
  let reported;
  const out=await runAppServer({cwd:process.cwd(),prompt:'test',resumeConversationId:'th',timeoutMs:5000,
    onUsage:meta=>{if(meta.usage)reported=meta.usage;},
    boot:boot("if(method==='turn/start'){reply({turn:{id:'tr'}});"+
      "event('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:120,outputTokens:12,cachedInputTokens:90},last:{inputTokens:20,outputTokens:2,cachedInputTokens:10}}});"+
      "event('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:150,outputTokens:15,cachedInputTokens:110},last:{inputTokens:30,outputTokens:3,cachedInputTokens:20}}});"+
      "event('turn/completed',{turn:{id:'tr',status:'completed'}});}")});
  assert.deepEqual(reported,{inputTokens:50,outputTokens:5,cachedInputTokens:30});
  assert.deepEqual(out.usage,{...reported,contextTokens:30});
  assert.equal(out.peakContextTokens,30);
  assert.equal(out.modelRequests,2);
});

test('peak precedes the final step and duplicated notifications do not count as model requests',async()=>{
  const event=n=>"event('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:"+n+"},last:{inputTokens:"+(n===90000?90000:8000)+"}}});";
  const result=await runAppServer({cwd:process.cwd(),prompt:'test',timeoutMs:5000,
    boot:boot("if(method==='turn/start'){reply({turn:{id:'tr'}});"+event(90000)+event(90000)+event(98000)+
      "event('turn/completed',{turn:{id:'tr',status:'completed'}});}")});
  assert.equal(result.usage.inputTokens,98000);
  assert.equal(result.usage.contextTokens,8000);
  assert.equal(result.peakContextTokens,90000);
  assert.equal(result.modelRequests,2);
});

test('app-server handles early notifications and declined server requests without trusting other threads', async () => {
  const out = await runAppServer({cwd:process.cwd(),prompt:'test',timeoutMs:5000,boot:boot(
    "if(method==='turn/start'){if(params.sandboxPolicy.networkAccess !== false)process.exit(1);send({id:88,method:'item/commandExecution/requestApproval'});}" +
    "if(id===88 && result.decision==='decline'){event('turn/started',{turn:{id:'tr'}});" +
    "event('item/completed',{item:{type:'agentMessage',text:'OK'}});" +
    "event('item/completed',{threadId:'bad',item:{type:'agentMessage',text:'wrong'}});" +
    "event('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:8,outputTokens:2}}});" +
    "event('turn/completed',{turn:{id:'tr',status:'completed'}});send({id:startId,result:{turn:{id:'tr'}}});}"
  )});
  assert.equal(out.text,'OK');
  assert.deepEqual(out.usage,{inputTokens:8,outputTokens:2});
});

test('app-server sends steer to the current turn and interrupts on cancellation', async () => {
  const ac = new AbortController();
  let steered = false;
  await assert.rejects(runAppServer({cwd:process.cwd(),prompt:'test',signal:ac.signal,timeoutMs:5000,boot:boot(
    "if(method==='turn/start')reply({turn:{id:'tr'}});" +
    "if(method==='turn/steer' && params.expectedTurnId==='tr' && params.input[0].text==='more')reply({turnId:'tr'});" +
    "if(method==='turn/interrupt')reply({});"
  ), onReady: steer=>void steer('more').then(()=>{steered=true;ac.abort(new Error('cancel test'));})}),/cancel test/);
  assert.equal(steered,true);
});

test('native preflight refuses a different account, provider, model, enabled external tool or extra root before sending input', async () => {
  for (const [settings, expected] of [
    [{account:'apiKey'}, /ChatGPT/],
    [{provider:'custom'}, /模型/],
    [{model:'unexpected'}, /模型/],
    [{server:'ready'}, /MCP/],
    [{writableRoots:[tmpdir()]}, /受限写入/],
  ]) {
    let sent = false;
    await assert.rejects(runAppServer({cwd:process.cwd(),prompt:'test',model:settings.model ?? 'm',timeoutMs:5000,
      boot:boot('',settings),onUsage: update=>{if(update.sent)sent=true;}}),expected);
    assert.equal(sent,false);
  }
});

test('partial commentary does not suppress the interrupt on timeout', async t => {
  const root=await fixture(t);
  const flag=path.join(root,'interrupt');
  await assert.rejects(runAppServer({cwd:root,prompt:'test',timeoutMs:1200,boot:boot(
    "if(method==='turn/start'){reply({turn:{id:'tr'}});event('item/completed',{item:{type:'agentMessage',text:'partial'}});}" +
    `if(method==='turn/interrupt'){require('node:fs').writeFileSync(${JSON.stringify(flag)},params.turnId);reply({});}`
  )}),/超时/);
  assert.equal(await readFile(flag,'utf8'),'tr');
});
