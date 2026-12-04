import test from 'node:test';import assert from 'node:assert/strict';import {behaviorRepairReferenceGuide} from '../lib/verification-behavior-repair-guide.mjs';
test('repair feedback projects exact operation/assertion order without modifying checks',()=>{
 const proposal={steps:[{id:'read',type:'request',requirementIds:['R'],request:{assertions:[{id:'ok'}]}}],browser:{sessions:['visitor'],groups:[{id:'flow',sessions:['visitor']}],steps:[{id:'open',session:'visitor',op:'goto',requirementIds:['R']},{id:'result',session:'visitor',op:'text',requirementIds:['R'],value:'Expected'}]}};
 const old=structuredClone(proposal);const guide=behaviorRepairReferenceGuide(proposal,{issues:[{code:'wrong_requirement'},{code:'shared_assertion'},{code:'assertion_before_operation'}]});
 assert.ok(guide.includes('step:read'));assert.ok(guide.includes('check:ok'));assert.ok(guide.includes('"scenarioId":"flow"'));assert.ok(guide.includes('"position":1,"role":"assertion"'));assert.ok(guide.includes('拆成同一behaviorId的多条映射'));assert.deepEqual(proposal,old);
});
test('invalid candidate produces no invented reference inventory',()=>assert.equal(behaviorRepairReferenceGuide({}, {issues:[]}),''));
