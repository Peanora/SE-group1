import test from 'node:test';import assert from 'node:assert/strict';import {behaviorRepairReferenceGuide,behaviorRepairDiagnostics} from '../lib/verification-behavior-repair-guide.mjs';
import {diagnoseBrowserScenarioShape} from '../lib/browser-scenario-repair.mjs';
test('repair feedback projects exact operation/assertion order without modifying checks',()=>{
 const proposal={steps:[{id:'read',type:'request',requirementIds:['R'],request:{assertions:[{id:'ok'}]}}],browser:{sessions:['visitor'],groups:[{id:'flow',sessions:['visitor']}],steps:[{id:'open',session:'visitor',op:'goto',requirementIds:['R']},{id:'result',session:'visitor',op:'text',requirementIds:['R'],value:'Expected'}]}};
 const old=structuredClone(proposal);const guide=behaviorRepairReferenceGuide(proposal,{issues:[{code:'wrong_requirement'},{code:'shared_assertion'},{code:'assertion_before_operation'}]});
 assert.ok(guide.includes('step:read'));assert.ok(guide.includes('check:ok'));assert.ok(guide.includes('"scenarioId":"flow"'));assert.ok(guide.includes('"position":1,"role":"assertion"'));assert.ok(guide.includes('拆成同一behaviorId的多条映射'));assert.deepEqual(proposal,old);
});
test('invalid candidate produces no invented reference inventory',()=>assert.equal(behaviorRepairReferenceGuide({}, {issues:[]}),''));

test('native browser repair retains exact references and conflict guidance',()=>{
 const browser={sessions:['visitor'],steps:[{id:'open',session:'visitor',op:'goto',requirementIds:['R']},{id:'result',session:'visitor',op:'text',requirementIds:['R'],value:'Expected'}]};
 const before=structuredClone(browser);
 const guide=behaviorRepairReferenceGuide(browser,{issues:[{code:'shared_assertion'},{code:'wrong_requirement'}]},{stage:'browser'});
 assert.ok(guide.includes('shared_assertion'));assert.ok(guide.includes('wrong_requirement'));
 assert.ok(guide.includes('"scenarioId":"browser"'));assert.ok(guide.includes('"id":"result","position":1,"role":"assertion"'));
 assert.deepEqual(browser,before);
});

test('shape failures still expose independent mapping errors without changing the draft',()=>{
 const browser={version:1,sessions:['visitor'],steps:[{id:'open',session:'visitor',op:'goto',requirementIds:['R']},{id:'result',session:'visitor',op:'text',requirementIds:['R'],value:'Expected',dependsOn:['open']}],behaviorMappings:[{behaviorId:'R-B1',scenarioId:'browser',operationStepIds:['result'],assertionStepIds:['result']}]};
 const before=structuredClone(browser);const requirements=[{id:'R',behaviors:[{id:'R-B1',description:'Expected result',kind:'browser'}]}];
 assert.match(diagnoseBrowserScenarioShape(browser).message,/不支持 dependsOn/);
 const guide=behaviorRepairDiagnostics(browser,requirements,{stage:'browser'});
 assert.match(guide,/same_operation_and_assertion/);assert.match(guide,/"id":"open"/);
 assert.deepEqual(browser,before);
});
