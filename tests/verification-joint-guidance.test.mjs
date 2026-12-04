import test from 'node:test';
import assert from 'node:assert/strict';
import { createVerificationModel } from '../lib/verification-model.mjs';
const binding={projectId:'p',runId:'r',specRevision:'a'.repeat(64),planRevision:'b'.repeat(64)};
const requirements=[{id:'API',text:'Read note'},{id:'UI',text:'Show editor'}];
const input={task:{title:'Note'},requirements,binding,engineeringContract:{routes:[{method:'GET',path:'/api/note',requirementIds:['API']}],views:[{path:'/',requirementIds:['UI'],selectors:[{testId:'editor',role:'textbox'}]}]},behaviorRequirements:[{id:'UI',behaviors:[{id:'UI-B1',description:'Show editor',kind:'browser'}]}]};
const proposal=()=>({version:1,id:'note',name:'Note',sessions:[],steps:[
 {id:'read',type:'request',dependsOn:[],requirementIds:['API'],request:{id:'note',method:'GET',path:'/api/note',assertions:[{id:'api_ok',op:'status',value:200}]}},
 {id:'page',type:'request',dependsOn:[],requirementIds:['UI'],request:{id:'home',method:'GET',path:'/',assertions:[{id:'home_ok',op:'status',value:200}]}},
],browser:{version:1,sessions:['visitor'],groups:[{id:'reading',sessions:['visitor']}],steps:[{id:'open',session:'visitor',requirementIds:['UI'],op:'goto',path:'/'},{id:'editor',session:'visitor',requirementIds:['UI'],op:'visible',testId:'editor',value:true}]},behaviorMappings:[{behaviorId:'UI-B1',scenarioId:'reading',operationStepIds:['open'],assertionStepIds:['editor']}]});
function model(value,inspect=()=>{}){return createVerificationModel({config:{baseUrl:'https://example.invalid/v1',model:'fixture',apiKey:'test-fixture-key'},fetchImpl:async(_url,options)=>{inspect(JSON.parse(options.body));return new Response(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(value)}}],usage:{prompt_tokens:1,completion_tokens:1}}));}});}
test('joint contract explains page-only HTTP obligations and accepts nested browser grouping',async()=>{
 const result=await model(proposal(),body=>{const system=body.messages[0].content;assert.ok(system.includes('browser.groups'));assert.ok(system.includes('不能在根对象输出 groups'));assert.ok(system.includes('httpBehaviorWitnesses 是只读输入资料'));assert.ok(system.includes('"path":"/","requirementIds":["UI"]'));assert.ok(system.includes('业务接口需求继续由对应接口结果验证'));assert.deepEqual(JSON.parse(body.messages[1].content),input);})(input);
 assert.deepEqual(result.proposal,proposal());assert.equal(result.coverage,'structural_only');
});
for(const extra of [{groups:[{id:'misplaced',sessions:['visitor']}]},{httpBehaviorWitnesses:[]},{approved:true}])test('joint output rejects misplaced or authority fields '+Object.keys(extra)[0],async()=>{
 let receipt;await assert.rejects(model({...proposal(),...extra})({...input,onReceipt:r=>{receipt=r;}}),{code:'invalid_model_response'});assert.deepEqual(JSON.parse(receipt.content),{...proposal(),...extra});
});
test('browser-only checks cannot conceal missing HTTP coverage for a page requirement',async()=>{
 const p=proposal();p.steps=p.steps.slice(0,1);await assert.rejects(model(p)(input),{code:'invalid_model_response'});
});
