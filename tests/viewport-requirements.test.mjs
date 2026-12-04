import test from 'node:test';import assert from 'node:assert/strict';
import {requiresViewportProof} from '../lib/viewport-requirements.mjs';
import {engineeringBrowserIssue} from '../lib/engineering-browser-readiness.mjs';
import {browserScopeObligations} from '../lib/verification-task-scope-inference.mjs';
for(const requirement of [
 {title:'中文界面与多设备可操作',description:'页面使用中文界面，需在桌面和手机浏览器上均可正常操作完成输入与转换流程。'},
 {title:'界面',sourceQuote:'中文界面，桌面和手机可操作。'},
 {title:'界面',acceptance:['在手机浏览器中可完成输入、点击转换并看到结果。']},
 {text:'R\nResponsive page layout'},
])test('explicit viewport requirement from '+JSON.stringify(requirement),()=>{
 const r={id:'R',...requirement};assert.equal(requiresViewportProof(r),true);
 const value={tasks:[],routes:[],views:[{path:'/',requirementIds:['R'],selectors:[{testId:'convert',role:'button'}]}]};
 assert.match(engineeringBrowserIssue({requirements:[r]},value),/布局区域/);
 value.views[0].selectors.push({testId:'layout',role:'main'});assert.equal(engineeringBrowserIssue({requirements:[r]},value),'');
 const context={requirements:[{...r,text:[r.title,r.description,r.sourceQuote,...(r.acceptance??[]),r.text].filter(Boolean).join('\n')}],engineeringContract:value};
 assert.ok(browserScopeObligations(context).viewportRequirements.includes('R'));
});
for(const text of ['请输入手机号码','输入手机号码并显示校验状态','不要求手机界面适配','无需响应式布局','mobile phone number','仅桌面浏览器可用'])test('does not add viewport requirements for '+text,()=>assert.equal(requiresViewportProof({text}),false));

import {browserEngineeringIssues} from '../lib/verification-task-scope-inference.mjs';
test('textbox label text cannot freeze as an impossible native input text assertion',()=>{
 const engineering={routes:[],views:[{path:'/',requirementIds:['R'],selectors:[{testId:'input',role:'textbox'}]}]};
 const browser={sessions:['visitor'],steps:[{id:'open',session:'visitor',op:'goto',path:'/',requirementIds:['R']},{id:'label',session:'visitor',op:'text',testId:'input',value:'摄氏温度',requirementIds:['R']}]};
 const issues=browserEngineeringIssues(browser,engineering,[{id:'R',text:'输入摄氏温度'}],[]);assert.ok(issues.some(i=>i.message.includes('不能读取表单控件')));
 browser.steps[1]={...browser.steps[1],op:'value',value:''};assert.equal(browserEngineeringIssues(browser,engineering,[{id:'R',text:'输入摄氏温度'}],[]).length,0);
});

import {normalizeBrowserScenario} from '../lib/browser-scenario-contract.mjs';
test('empty result text is a precise assertion, while whitespace-only expectations stay invalid',()=>{
 const scenario={version:1,sessions:['visitor'],steps:[{id:'open',session:'visitor',op:'goto',path:'/',requirementIds:['R']},{id:'initial',session:'visitor',op:'text',testId:'result',value:'',requirementIds:['R']}]};
 assert.equal(normalizeBrowserScenario(scenario,['R']).steps[1].value,'');scenario.steps[1].value='   ';assert.throws(()=>normalizeBrowserScenario(scenario,['R']));
});
