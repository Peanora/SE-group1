import test from 'node:test';import assert from 'node:assert/strict';
import{browserItemTextFailure,browserItemLocatorFailure}from'../lib/verification-browser-item-text.mjs';
const contract={views:[{path:'/',selectors:[{testId:'items',role:'list'},{testId:'item',role:'listitem'},{testId:'delete',role:'button'}]}]};
const definition={browser:{steps:[{id:'open',session:'u',op:'goto',path:'/'},{id:'label',session:'u',op:'text',testId:'item',value:'苹果'},{id:'remove',session:'u',op:'click',testId:'delete',itemTestId:'item',sourceText:'苹果'}]}};
function report(overrides={}){return{checks:[{id:'BROWSER-DESKTOP-label',passed:false,expected:'苹果',actual:JSON.stringify({operation:'text',testId:'item',expected:'苹果',observed:{count:1,visible:true,text:'苹果\n删除'},currentGuardSatisfied:true,...overrides})}]};}
test('only real observed same-label action text can route this defect to checklist repair without changing its definition',()=>{
  const before=structuredClone(definition);assert.equal(browserItemTextFailure({definition,engineeringContract:contract,browserReport:report()}).stepId,'label');assert.deepEqual(definition,before);
  for(const browserReport of[report({currentGuardSatisfied:false}),report({observed:{count:2,visible:true,text:'苹果\n删除'}}),report({observed:{count:1,visible:true,text:'香蕉\n删除'}}),report({observed:{count:1,visible:true,text:'苹果\n额外业务'}}),{checks:[{id:'BROWSER-DESKTOP-label',passed:false,expected:'苹果',actual:'not JSON'}]}])assert.equal(browserItemTextFailure({definition,engineeringContract:contract,browserReport}),null);
});
test('observed multiple matching cards routes a locator defect, while a missing or wrong card remains a business failure',()=>{
  const actual={operation:'click',testId:'delete',expected:{control:'delete',item:'item',label:'苹果'},observed:{itemCount:2,controlCount:0},currentGuardSatisfied:true};
  const report=value=>({checks:[{id:'BROWSER-DESKTOP-remove',passed:false,actual:JSON.stringify(value)}]});
  assert.equal(browserItemLocatorFailure({definition,browserReport:report(actual)}).stepId,'remove');
  for(const value of[{...actual,currentGuardSatisfied:false},{...actual,observed:{itemCount:0,controlCount:0}},{...actual,expected:{...actual.expected,label:'香蕉'}}])assert.equal(browserItemLocatorFailure({definition,browserReport:report(value)}),null);
});
test('a normal independent label or an unbound page is not diagnosed as whole-row text',()=>{
  const changed=structuredClone(contract);changed.views[0].selectors[1].role='status';assert.equal(browserItemTextFailure({definition,engineeringContract:changed,browserReport:report()}),null);
  const raw=structuredClone(definition);raw.browser.steps.shift();assert.equal(browserItemTextFailure({definition:raw,engineeringContract:contract,browserReport:report()}),null);
});

test('duplicate membership compilation only binds the exact next approved ordinal click', async()=>{
 const {compileBrowserMultiplicityProofs,browserMembershipFailure}=await import('../lib/verification-browser-item-text.mjs');
 const raw={browser:{steps:[{id:'see',op:'containsItem',session:'u',testId:'list',itemTestId:'row',value:'苹果'}, {id:'delete',op:'click',session:'u',testId:'delete',itemTestId:'row',sourceText:'苹果',itemIndex:1,expectedItemCount:2}]}},before=structuredClone(raw);
 const result=compileBrowserMultiplicityProofs(raw);assert.equal(result.definition.browser.steps[0].expectedItemCount,2);assert.deepEqual(raw,before);assert.deepEqual(result.definition.browser.steps[1],before.browser.steps[1]);assert.equal(compileBrowserMultiplicityProofs(result.definition).corrections.length,0);
 const actual={operation:'containsItem',testId:'list',expected:{container:'list',item:'row',label:'苹果'},observed:{itemCount:2,targetCount:1,targetVisible:true},currentGuardSatisfied:true};
 const report=value=>({checks:[{id:'BROWSER-DESKTOP-see',passed:false,actual:JSON.stringify(value)}]});assert.equal(browserMembershipFailure({definition:raw,browserReport:report(actual)}).stepId,'see');assert.equal(browserMembershipFailure({definition:raw,browserReport:report({...actual,observed:{...actual.observed,itemCount:3}})}),null);
 const bad=structuredClone(raw);bad.browser.steps[1].sourceText='香蕉';assert.equal(compileBrowserMultiplicityProofs(bad).corrections.length,0);
});
