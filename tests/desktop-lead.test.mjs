import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { openAgentThread } from '../desktop/cli/app-server.mjs';
import { agentBridge, createLeadModels } from '../desktop/cli/lead.mjs';
import { createDesktopWorkflows } from '../desktop/cli/workflow.mjs';

// A real JSON-RPC pipe. The peer has no model credentials and cannot send model requests.
function peer() {
  const code = [
    'let n=0;const emit=x=>console.log(JSON.stringify(x));',
    "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
    'const {method,params,id,result}=JSON.parse(line);const reply=result=>emit({id,result});',
    "if(method==='initialize'&&params.capabilities.experimentalApi)reply({});",
    "if(method==='account/read')reply({account:{type:'chatgpt'}});",
    "if(method==='config/read')reply({config:{mcp_servers:{local:{enabled:true}}}});",
    "if(method==='thread/start'&&params.config.mcp_servers.local.enabled===false&&params.dynamicTools[0].name==='taskflow')reply({model:'gpt',cwd:params.cwd,modelProvider:'openai',thread:{id:'good'},sandbox:{type:'readOnly',networkAccess:false},approvalPolicy:'never'});",
    "if(method==='mcpServerStatus/list')reply({data:[]});",
    "if(method==='turn/start')n++;const turnId='turn-'+n,threadId='good';",
    'const event=(method,values)=>emit({method,params:{turnId,threadId,...values}});',
    "const tool=(id,over={})=>emit({method:'item/tool/call',id,params:{turnId,threadId,tool:'taskflow',callId:'request-'+n,arguments:{actions:[{tool:'list'}]},...over}});",
    "if(method==='turn/start'){reply({turn:{id:turnId}});event('turn/started',{});",
    "event('item/agentMessage/delta',{threadId:'other',itemId:'wrong',delta:'other thread'});",
    "event('item/agentMessage/delta',{turnId:'stale',itemId:'wrong',delta:'stale'});",
    "event('item/reasoning/textDelta',{itemId:'private',delta:'hidden'});",
    "event('item/agentMessage/delta',{itemId:'part',delta:'message '+n});tool(600,{threadId:'other'});}",
    'if(id===600&&result.success===false)tool(601);',
    "if(id===601&&result.success&&result.contentItems[0].text.includes('received'))tool(602);",
    "if(id===602&&!result.success){event('item/completed',{item:{type:'agentMessage',text:'done '+n}});event('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:10*n,outputTokens:2*n}}});event('turn/completed',{turn:{id:turnId,status:'completed'}});}",
    '});',
  ].join('\n');
  return spawn(process.execPath, ['-e', code], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}
test('native tool events are scoped, consumed once, and two turns use the same thread', async () => {
  const signal = AbortSignal.timeout(7000);
  const thread = await openAgentThread({
    cwd: process.cwd(),
    model: 'gpt',
    bridge: agentBridge,
    signal,
    boot: peer,
  });
  try {
    const actionLog = [];
    for (let i = 1; i <= 2; i++) {
      const deltas = [];
      const response = await thread.turn({
        onDelta: (id, text) => deltas.push([id, text]),
        prompt: 'do it',
        signal,
        invoke: async (actions) => {
          actionLog.push(actions);
          return [{ ok: true, result: 'received' }];
        },
      });
      assert.equal(response.text, 'done ' + i);
      assert.deepEqual(deltas, [['part', 'message ' + i]]);
      assert.equal(response.threadId, 'good');
      assert.equal(response.usage.inputTokens, 10);
    }
    assert.deepEqual(actionLog, [[{ tool: 'list' }], [{ tool: 'list' }]]);
  } finally {
    await thread.close();
  }
});
test('native lead and API reviewer keep their actual model and provider identity', () => {
  const registry = {
    view: () => [{ id: 'codex-local', model: 'local', configured: true, role: true, supportedEfforts: ['high'] }],
  };
  const settings = {
    resolveProvider: (id) => ({
      model: 'review-model',
      baseUrl: 'https://example.invalid/' + id,
      apiKey: 'fake-secret',
    }),
  };
  const lead = createLeadModels({ workflows: createDesktopWorkflows(registry, settings), registry });
  const bindings = lead.bind(
    {
      executor: 'native',
      targetId: 'codex-local',
      model: 'gpt',
      reasoningEffort: 'high',
      overrides: { review: { targetId: 'reviewer' } },
    },
    true,
  );
  assert.equal(bindings.lead.executor, 'native');
  assert.equal(bindings.spec.executor, 'native');
  assert.equal(bindings.lead.reasoningEffort, 'high');
  assert.equal(bindings.review.targetId, 'reviewer');
  assert.equal(bindings.review.model, 'review-model');
  assert.doesNotMatch(JSON.stringify(bindings), /fake-secret|example\.invalid/);
  const preview = lead.preview({
    executor: 'native',
    targetId: 'codex-local',
    model: 'gpt',
    reasoningEffort: 'high',
    overrides: { review: { targetId: 'reviewer' } },
  });
  assert.deepEqual(Object.keys(preview.nodes), ['lead', 'spec', 'planning', 'review']);
  assert.equal(preview.nodes.lead.executor, bindings.lead.executor);
  assert.equal(preview.nodes.review.model, bindings.review.model);
  assert.doesNotMatch(JSON.stringify(preview), /fake-secret|fingerprint|example\.invalid/);
});
