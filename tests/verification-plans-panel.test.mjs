import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';

const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64), d = 'd'.repeat(64);
const marker = '<img src=x onerror="window.injected=true"><script>window.injected=true</script>';
const context = { projectId: 'project-a', runId: 'run-a', specRevision: a, planRevision: b, planningStatus: 'confirmed' };
const definition = { version: 1, id: 'http-checks', name: 'HTTP结构检查', sessions: [], steps: [], limits: {} };
function row(overrides = {}) { return { id: 'proposal-1', projectId: 'project-a', runId: 'run-a', attempt: 1, status: 'draft', current: true,
  coverage: 'structural_only', executed: false, approved: false, notice: '仅测试定义与人工审阅，尚未执行测试或证明软件通过。',
  binding: { projectId: 'project-a', runId: 'run-a', specRevision: a, planRevision: b, sourceRevision: c, sourceGeneration: 1, engineeringHash: c, contextHash: c, policyHash: d },
  revision: a, proposal: definition, manifestHash: b, policyHash: d, approval: null, history: [], model: 'fixture-model', usage: { inputTokens: null, outputTokens: null },
  finishReason: null, dispatched: true, receiptState: 'saved', receipt: { sha256: c, bytes: 123 }, error: null, errorCode: null, startedAt: '2026-11-14T00:00:00Z', finishedAt: '2026-11-14T00:00:01Z',
  actions: { canCancel: false, canRevise: true, canApprove: true, canReject: true }, ...overrides }; }
function fixture() { return { coverage: 'structural_only', capabilities: { canPropose: true, contractRevision: d, budget: { timeoutMs: 600_000 }, model: 'fixture-model', reason: null }, proposals: [row()] }; }
const harness = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><main style="max-width:1100px;margin:auto"><div id="panel"></div></main><script type="module">
import {createVerificationPlans} from '/verification-plans.js';
window.ctx=${JSON.stringify(context)};window.initial=${JSON.stringify(fixture())};window.states={a:structuredClone(window.initial),b:structuredClone(window.initial)};
for(const r of window.states.b.proposals){r.projectId='project-b';r.runId='run-b';r.binding.projectId='project-b';r.binding.runId='run-b';}
window.requests=[];window.errors=[];window.holds={};window.pending=[];window.mode={};window.counter=1;window.automaticRetries=[];
const stateKey=url=>decodeURIComponent(url.split('/')[3])==='project-b'||decodeURIComponent(url.split('/')[5])==='run-b'?'b':'a';
window.release=async(index,opts={})=>{const p=window.pending[index];if(opts.error){p.reject(Object.assign(new Error(opts.error),{status:opts.status}));return;}try{p.resolve(opts.response??await p.execute());}catch(e){p.reject(e);}};
const api=(url,options={})=>{
 const method=options.method||'GET',key=stateKey(url),body=options.body?JSON.parse(options.body):null,snapshot=structuredClone(window.states[key]);window.requests.push({url,method,body});
 const execute=async()=>{
  if(method==='GET'){
   if(window.mode.getStatus)throw Object.assign(new Error('读取测试提案失败'),{status:window.mode.getStatus});
   if(url.includes('/repair-draft'))return {proposalId:decodeURIComponent(url.split('/').at(-2)),diagnostic:structuredClone(window.mode.diagnostic),...(url.endsWith('?edit=1')?{draft:structuredClone(window.initial.proposals[0].proposal)}:{})};
   return snapshot;
  }
  if(window.mode.postStatus)throw Object.assign(new Error('提案操作失败，编辑内容保留'),{status:window.mode.postStatus});
  const state=window.states[key],action=url.split('/').at(-1),id=decodeURIComponent(url.split('/').at(-2));let target;
  if(action==='propose'){
   target=structuredClone(state.proposals[0]??window.initial.proposals[0]);target.id='proposal-'+(++window.counter);Object.assign(target,{status:'generating',proposal:null,revision:null,approved:false,attempt:window.counter,history:[],actions:{canCancel:true,canRevise:false,canApprove:false,canReject:false}});
   state.proposals.push(target);state.capabilities.canPropose=false;
  }else if(action==='import'||action==='recover-login'){
   if(action==='recover-login'&&window.mode.recoveryReason)return {proposal:null,reason:window.mode.recoveryReason};
   const definition=action==='import'?body.proposal:{...window.initial.proposals[0].proposal,browser:{version:1,steps:[{id:'login',op:'goto'}]}};
   target=structuredClone(window.initial.proposals[0]);Object.assign(target,{id:'manual-'+(++window.counter),origin:'manual',status:'draft',proposal:definition,revision:'${c}',approved:false,approval:null,attempt:window.counter,history:[],model:null,usage:{inputTokens:0,outputTokens:0},dispatched:false,receipt:null,receiptState:'not_applicable',actions:{canCancel:false,canRevise:true,canApprove:true,canReject:true}});state.proposals.push(target);
  }else{
   target=state.proposals.find(x=>x.id===id);if(action==='cancel'){target.status=window.mode.cancelState||'cancel_requested';target.actions.canCancel=false;}
   else if(action==='revise'){target.history.push({revision:target.revision,manifestHash:target.manifestHash,status:'revised',feedback:body.feedback,at:'now'});target.revision='${c}';target.proposal=body.proposal;target.status='draft';target.approved=false;target.approval=null;}
   else if(action==='approve'){target.status='approved';target.approved=true;target.approval={id:'approval-1',revision:target.revision,approvedAt:'now',feedback:body.feedback,phase:'definition_only',coverage:'structural_only'};target.history.push({revision:target.revision,status:'approve',feedback:body.feedback,at:'now'});target.actions.canApprove=false;}
   else if(action==='reject'){target.status='rejected';target.approved=false;target.history.push({revision:target.revision,status:'reject',feedback:body.feedback,at:'now'});target.actions.canApprove=false;target.actions.canReject=false;}
  }
  if(window.mode.holdConfirmation)window.holds['GET:'+key]=1;
  if(window.mode.postThenFail)throw Object.assign(new Error('连接中断，操作结果未知'),{status:503});
  return {proposal:structuredClone(target)};
 };
 const hold=method+':'+key;if(window.holds[hold]){window.holds[hold]--;return new Promise((resolve,reject)=>window.pending.push({url,method,body,execute,resolve,reject}));}return execute();
};
window.panel=createVerificationPlans({api,getContext:()=>window.ctx,onError:e=>window.errors.push(e.message),
 failureRecovery:true,canEdit:()=>window.mode.canEdit!==false,
 getAutomaticRetry:()=>window.mode.automaticRetry,onAutomaticRetry:intent=>window.automaticRetries.push(intent),
 automated:()=>window.mode.automated===true});
await window.panel.mount(document.querySelector('#panel'));window.ready=true;
</script></body></html>`;
let browser, server, address;
before(async () => {
  const module = await readFile(new URL('../public/verification-plans.js', import.meta.url));
  const draft = await readFile(new URL('../public/verification-draft.js', import.meta.url));
  const modules = new Map([['/verification-plans.js', module], ['/verification-draft.js', draft]]);
  server = http.createServer((req, res) => {
    if (modules.has(req.url)) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(modules.get(req.url)); }
    else { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(harness); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); address = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ channel: 'msedge', headless: true });
});
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)); });
async function pageFor(t, viewport = { width: 1440, height: 1000 }) {
  const page = await browser.newPage({ viewport }), errors = [];
  page.on('pageerror', value => errors.push(value.message)); page.on('console', value => { if (value.type() === 'error') errors.push(value.text()); });
  t.after(async () => { assert.deepEqual(errors, [], 'real browser must have no script/console errors'); await page.close(); });
  await page.goto(address); await page.waitForFunction(() => window.ready); return page;
}
const json = page => page.getByLabel('HTTP测试定义 JSON', { exact: true });
const feedback = page => page.getByLabel('修订或审阅依据（必填，最多5000字）', { exact: true });
const select = page => page.getByLabel('测试提案记录', { exact: true });
const importJSON = page => page.getByLabel('待导入测试定义 JSON', { exact: true });
const importFeedback = page => page.getByLabel('导入依据（必填，最多5000字）', { exact: true });
const button = (page, name) => page.getByRole('button', { name, exact: true });
const propose = page => button(page, '生成独立测试提案');
const revise = page => button(page, '保存提案修订');
const approve = page => button(page, '认可测试定义（尚未运行）');
const reject = page => button(page, '驳回测试定义');
const consent = page => page.getByRole('checkbox');
const refresh = page => page.evaluate(() => window.panel.refresh());
async function settle(page) { await page.waitForFunction(() => document.querySelector('.verification-plans select')?.disabled === false); }

test('model proposal requires exact current consent without attempt counters and never means software passed', async t => {
  const page = await pageFor(t); assert.equal(await propose(page).isDisabled(), true); await consent(page).check(); assert.equal(await propose(page).isEnabled(), true);
  await propose(page).click(); await page.waitForFunction(() => document.querySelector('select').value === 'proposal-2');
  const request = await page.evaluate(() => window.requests.find(x => x.method === 'POST'));
  assert.equal(request.url, '/api/projects/project-a/runs/run-a/verification-plans/propose'); assert.deepEqual(request.body, { contractRevision: d });
  assert.match(await page.locator('.verification-plans').innerText(), /尚未运行/); assert.match(await page.locator('.verification-plans').innerText(), /输入 未知 \/ 输出 未知/);
  assert.match(await page.locator('.vp-budget').innerText(), /模型用量按实际记录。单次请求时限 10 分钟/u);
  assert.doesNotMatch(await page.locator('.vp-budget').innerText(), /剩余|最多/u);
  assert.equal(await page.locator('a').count(), 0); assert.equal(await consent(page).isChecked(), false); assert.equal(await approve(page).isDisabled(), true);
});

test('settled proposal history does not reduce permission to generate another checklist', async t => {
  const page = await pageFor(t);
  await page.evaluate(() => {
    const state = window.states.a;
    state.proposals = Array.from({ length: 7 }, (_, index) => ({ ...state.proposals[0],
      id: `proposal-${index + 1}`, attempt: index + 1, origin: 'model', status: 'failed',
      proposal: null, revision: null, errorCode: 'model_timeout', receiptState: 'not_received' }));
    window.counter = 7;
  });
  await refresh(page);
  assert.match(await select(page).locator('option[value="proposal-7"]').textContent(), /第7次/u);
  await consent(page).check();
  assert.equal(await propose(page).isEnabled(), true);
  await propose(page).click();
  await page.waitForFunction(() => document.querySelector('select').value === 'proposal-8');
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.method === 'POST').length), 1);
});

test('staged generation shows the next request and exposes incomplete HTTP steps read-only', async t => {
  const page = await pageFor(t, { width: 390, height: 844 });
  await page.evaluate(() => {
    const { capabilities, proposals } = window.states.a;
    capabilities.budget.timeoutMs = 120000;
    Object.assign(proposals[0], { generationStage: 'http', nextGenerationStage: 'http-supplement', missingHttpRequirementIds: ['REQ-3'] });
    Object.assign(proposals[0].actions, { canApprove: false, canRevise: false, canReject: false });
  });
  await refresh(page);
  assert.match(await page.locator('.verification-plans').innerText(), /已保存接口检查，还需补齐 1 项需求/u);
  assert.equal(await json(page).getAttribute('readonly'), '');
  assert.equal(await approve(page).isDisabled(), true);
  const supplement = button(page, '补齐接口清单');
  assert.equal(await supplement.isDisabled(), true);
  await consent(page).check();
  assert.equal(await supplement.isEnabled(), true);
  await page.evaluate(() => {
    const { proposals, capabilities } = window.states.a;
    Object.assign(proposals[0], { generationStage: 'http-supplement', nextGenerationStage: 'browser', missingHttpRequirementIds: [] });
    capabilities.contractRevision = 'e'.repeat(64);
  });
  await refresh(page);
  assert.equal(await consent(page).isChecked(), false);
  assert.match(await page.locator('.verification-plans').innerText(), /继续生成浏览器清单后，可确认联合清单/u);
  await consent(page).check();
  await button(page, '继续生成浏览器清单').click();
  const request = await page.evaluate(() => window.requests.find(x => x.method === 'POST'));
  assert.match(request.url, /\/propose$/u);
  assert.deepEqual(request.body, { contractRevision: 'e'.repeat(64) });
});

test('invalid quote fields, approval status, contract/model/deadline changes and backend refusal withdraw paid permission', async t => {
  const page = await pageFor(t);
  for (const change of [cap => cap.canPropose = false, cap => cap.contractRevision = 'bad', cap => cap.model = null, cap => cap.budget = null, cap => cap.budget.timeoutMs = 600_001, cap => cap.budget.timeoutMs = 0]) {
    await page.evaluate(change => { window.states.a = structuredClone(window.initial); (0,eval)('('+change+')')(window.states.a.capabilities); }, change.toString()); await refresh(page);
    assert.equal(await consent(page).isDisabled(), true); assert.equal(await propose(page).isDisabled(), true);
  }
  await page.evaluate(() => { window.states.a = structuredClone(window.initial); }); await refresh(page); await consent(page).check();
  for (const field of ['contract', 'model', 'deadline']) {
    await page.evaluate(field => { const cap = window.states.a.capabilities; if (field === 'contract') cap.contractRevision = 'e'.repeat(64); if (field === 'model') cap.model += '-changed'; if (field === 'deadline') cap.budget.timeoutMs = 45000; }, field);
    await refresh(page); assert.equal(await consent(page).isChecked(), false); await consent(page).check();
  }
  await page.evaluate(() => { window.ctx.planningStatus = 'awaiting_review'; }); await refresh(page); assert.equal(await propose(page).isDisabled(), true); assert.equal(await consent(page).isChecked(), false);
});

test('save and approve are separate exact revision operations; approve is definition-only with no preview, download or passed badge', async t => {
  const page = await pageFor(t), edited = { ...definition, name: '修订后的HTTP定义' }; await json(page).fill(JSON.stringify(edited)); await feedback(page).fill('补充边界检查');
  assert.equal(await approve(page).isDisabled(), true); await revise(page).click(); await settle(page);
  let requests = await page.evaluate(() => window.requests.filter(x => x.method === 'POST')); assert.deepEqual(requests[0].body, { revision: a, proposal: edited, feedback: '补充边界检查' });
  assert.equal(await page.evaluate(() => window.states.a.proposals[0].approved), false); assert.match(await page.locator('.verification-plans').innerText(), /已保存提案修订，尚未认可或运行/);
  assert.equal(await approve(page).isEnabled(), true); await approve(page).click(); await settle(page);
  requests = await page.evaluate(() => window.requests.filter(x => x.method === 'POST')); assert.deepEqual(requests[1].body, { revision: c, feedback: '补充边界检查' });
  assert.match(await page.locator('.verification-plans').innerText(), /已认可当前测试定义，尚未运行测试，不代表软件通过/);
  assert.equal(await page.locator('a,[class*="success"],[class*="passed"]').count(), 0);
});

test('reject has exact revision/feedback and no automatic rewrite or model request', async t => {
  const page = await pageFor(t); await feedback(page).fill('缺少权限异常定义'); await reject(page).click(); await settle(page);
  const request = await page.evaluate(() => window.requests.filter(x => x.method === 'POST'));
  assert.equal(request.length, 1); assert.deepEqual(request[0].body, { revision: a, feedback: '缺少权限异常定义' }); assert.match(request[0].url, /\/proposal-1\/reject$/);
  assert.equal(await json(page).inputValue(), JSON.stringify(definition, null, 2)); assert.equal(await approve(page).isDisabled(), true);
});

test('current binding, policy, revision and action fields all gate definition changes while invalid JSON stays in the editor', async t => {
  const page = await pageFor(t); await feedback(page).fill('审阅依据');
  for (const change of [row => row.current = false, row => row.binding.specRevision = 'f'.repeat(64), row => row.binding.planRevision = 'f'.repeat(64), row => row.binding.policyHash = 'f'.repeat(64), row => row.binding.sourceGeneration = null, row => row.revision = null, row => row.actions.canApprove = false]) {
    await page.evaluate(change => { window.states.a = structuredClone(window.initial); (0,eval)('('+change+')')(window.states.a.proposals[0]); }, change.toString()); await refresh(page); assert.equal(await approve(page).isDisabled(), true);
  }
  await page.evaluate(() => { window.states.a = structuredClone(window.initial); }); await refresh(page); await json(page).fill('{broken'); await revise(page).click();
  assert.match(await page.getByRole('alert').innerText(), /JSON格式无效/); assert.equal(await json(page).inputValue(), '{broken'); assert.equal(await page.evaluate(() => window.requests.filter(x => x.method === 'POST').length), 0);
});

test('polling preserves focus, selection, feedback, details and text-only unsafe content on desktop and 390px', async t => {
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    const page = await pageFor(t, viewport); await page.evaluate(marker => { const row = window.states.a.proposals[0]; row.notice = marker; row.error = marker; row.history = [{ revision: row.revision, status: 'reject', feedback: marker, at: marker }]; row.proposal.name = marker; }, marker); await refresh(page);
    await page.locator('summary').first().click(); await page.locator('summary').last().click(); await json(page).fill(marker); await feedback(page).fill(marker); await json(page).focus();
    await json(page).evaluate(el => el.setSelectionRange(2, 8)); await page.waitForTimeout(3200);
    assert.equal(await json(page).inputValue(), marker); assert.equal(await feedback(page).inputValue(), marker);
    assert.deepEqual(await json(page).evaluate(el => ({ focused: document.activeElement === el, start: el.selectionStart, end: el.selectionEnd })), { focused: true, start: 2, end: 8 });
    assert.equal(await page.locator('details[open]').count(), 2); assert.equal(await page.locator('.verification-plans img,.verification-plans script').count(), 0); assert.equal(await page.evaluate(() => window.injected), undefined);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
});

test('new server revision preserves typed old draft but disables stale save and approval until explicit current load', async t => {
  const page = await pageFor(t); await json(page).fill('old typed draft'); await feedback(page).fill('old feedback');
  await page.evaluate(c => { window.states.a.proposals[0].revision = c; window.states.a.proposals[0].proposal.name = 'server current'; }, c); await refresh(page);
  assert.equal(await json(page).inputValue(), 'old typed draft'); assert.equal(await revise(page).isDisabled(), true); assert.equal(await approve(page).isDisabled(), true); assert.match(await page.locator('.verification-plans').innerText(), /旧编辑内容已保留/);
  await button(page, '载入当前提案版本').click(); assert.equal(JSON.parse(await json(page).inputValue()).name, 'server current'); assert.equal(await feedback(page).inputValue(), '');
  await feedback(page).fill('current feedback'); assert.equal(await approve(page).isEnabled(), true);
  await json(page).focus(); await json(page).evaluate(el => el.setSelectionRange(2, 8)); const loaded = await json(page).inputValue();
  await page.evaluate(() => { window.states.a.proposals[0].revision = 'e'.repeat(64); window.states.a.proposals[0].proposal.name = 'another external version'; }); await refresh(page);
  assert.equal(await json(page).inputValue(), loaded); assert.deepEqual(await json(page).evaluate(el => ({ focused: document.activeElement === el, start: el.selectionStart, end: el.selectionEnd })), { focused: true, start: 2, end: 8 });
  assert.equal(await approve(page).isDisabled(), true);
});

test('draft sessions isolate project/run/revision and survive reload without approving saved browser text', async t => {
  const page = await pageFor(t); await json(page).fill('session A edit'); await feedback(page).fill('session A reason');
  await page.evaluate(() => { window.ctx = { ...window.ctx, projectId: 'project-b', runId: 'run-b' }; }); await refresh(page); await json(page).fill('session B edit');
  await page.evaluate(() => { window.ctx = { ...window.ctx, projectId: 'project-a', runId: 'run-a' }; }); await refresh(page); assert.equal(await json(page).inputValue(), 'session A edit');
  await page.reload(); await page.waitForFunction(() => window.ready); assert.equal(await json(page).inputValue(), 'session A edit'); assert.equal(await feedback(page).inputValue(), 'session A reason'); assert.equal(await approve(page).isDisabled(), true);
});

test('400/409/503 and unknown POST preserve input, show no fake saved result, and require current GET before actions recover', async t => {
  for (const status of [400, 409, 503]) {
    const page = await pageFor(t); await json(page).fill(JSON.stringify({ ...definition, name: 'keep me' })); await feedback(page).fill('keep feedback'); await page.evaluate(status => { window.mode.postStatus = status; }, status);
    await revise(page).click(); await page.getByRole('alert').waitFor({ state: 'visible' }); assert.match(await json(page).inputValue(), /keep me/); assert.equal(await feedback(page).inputValue(), 'keep feedback');
    assert.equal(await revise(page).isDisabled(), true); assert.equal(await approve(page).isDisabled(), true); assert.doesNotMatch(await page.locator('.verification-plans').innerText(), /后端已保存提案修订/);
    await page.evaluate(() => { window.mode.postStatus = 0; }); await refresh(page); assert.equal(await revise(page).isEnabled(), true);
  }
  const page = await pageFor(t); await consent(page).check(); await page.evaluate(() => { window.mode.postThenFail = true; }); await propose(page).click(); await page.getByRole('alert').waitFor({ state: 'visible' });
  assert.equal(await consent(page).isChecked(), false); assert.match(await page.locator('.verification-plans').innerText(), /结果未确认/); assert.equal(await page.evaluate(() => window.requests.filter(x => x.method === 'POST').length), 1);
  await refresh(page); assert.equal(await select(page).locator('option').count(), 2); assert.equal(await page.evaluate(() => window.requests.filter(x => x.method === 'POST').length), 1);
});

test('failed latest GET removes permissions without losing prior text, and a successful GET recovers', async t => {
  const page = await pageFor(t); await feedback(page).fill('review basis'); await consent(page).check(); await page.evaluate(() => { window.mode.getStatus = 503; }); await refresh(page);
  assert.equal(await feedback(page).inputValue(), 'review basis'); assert.equal(await approve(page).isDisabled(), true); assert.equal(await propose(page).isDisabled(), true);
  await page.evaluate(() => { window.mode.getStatus = 0; }); await refresh(page); assert.equal(await approve(page).isEnabled(), true); assert.equal(await consent(page).isChecked(), false);
  await page.evaluate(() => { window.mode.getStatus = 404; }); await refresh(page); assert.match(await page.getByRole('alert').innerText(), /尚未开放独立测试提案/);
});

test('a newer GET overtaking the POST confirmation GET still confirms the intent once without a false failure', async t => {
  const page = await pageFor(t); await json(page).fill(JSON.stringify({ ...definition, name: 'confirmed elsewhere' })); await feedback(page).fill('revision basis');
  await page.evaluate(() => { window.mode.holdConfirmation = true; }); await revise(page).click(); await page.waitForFunction(() => window.pending.length === 1);
  await refresh(page); assert.match(await page.locator('.verification-plans').innerText(), /后端已保存提案修订/); await page.evaluate(() => window.release(0)); await settle(page);
  assert.doesNotMatch(await page.locator('.verification-plans').innerText(), /尚未确认操作完成/); assert.equal(await page.getByRole('alert').isVisible(), false); assert.equal(await approve(page).isEnabled(), true);
});

test('POST success with failed GET remains unconfirmed until a later exact current GET, retaining edits made in flight', async t => {
  const page = await pageFor(t); await json(page).fill(JSON.stringify({ ...definition, name: 'submitted' })); await feedback(page).fill('submitted feedback');
  await page.evaluate(() => { window.mode.holdConfirmation = true; }); await revise(page).click(); await page.waitForFunction(() => window.pending.length === 1);
  await json(page).fill('newer local draft'); await page.evaluate(() => window.release(0, { error: 'confirmation unavailable', status: 503 })); await page.getByRole('alert').waitFor({ state: 'visible' });
  assert.doesNotMatch(await page.locator('.verification-plans').innerText(), /后端已保存提案修订/); assert.equal(await json(page).inputValue(), 'newer local draft');
  await refresh(page); assert.match(await page.locator('.verification-plans').innerText(), /后端已保存提案修订/); assert.equal(await json(page).inputValue(), 'newer local draft'); assert.equal(await revise(page).isDisabled(), true);
});

test('last GET wins over late success and failure, with stale error unable to revoke new permissions', async t => {
  for (const oldFailure of [false, true]) {
    const page = await pageFor(t); await feedback(page).fill('basis'); await page.evaluate(() => { window.holds['GET:a'] = 1; window.firstRead = window.panel.refresh(); }); await page.waitForFunction(() => window.pending.length === 1);
    await page.evaluate(() => { window.states.a.proposals[0].status = 'rejected'; window.states.a.proposals[0].actions.canApprove = false; }); await refresh(page);
    await page.evaluate(oldFailure => window.release(0, oldFailure ? { error: 'stale failed GET', status: 503 } : {}), oldFailure); await page.evaluate(() => window.firstRead);
    assert.equal(await approve(page).isDisabled(), true); assert.equal(await page.getByRole('alert').isVisible(), false); assert.match(await page.locator('.verification-plans').innerText(), /已驳回定义/);
  }
});

test('A to B to A epoch isolates old POST success/error/finally and keeps the newer action lock', async t => {
  for (const oldFailure of [false, true]) {
    const page = await pageFor(t); await feedback(page).fill('old A basis'); await page.evaluate(() => { window.holds['POST:a'] = 1; }); await approve(page).click(); await page.waitForFunction(() => window.pending.length === 1);
    await page.evaluate(() => { window.ctx.projectId = 'project-b'; window.ctx.runId = 'run-b'; }); await refresh(page); await feedback(page).fill('B basis');
    await page.evaluate(() => { window.ctx.projectId = 'project-a'; window.ctx.runId = 'run-a'; }); await refresh(page); await feedback(page).fill('new A basis'); await page.evaluate(() => { window.holds['POST:a'] = 1; }); await reject(page).click(); await page.waitForFunction(() => window.pending.length === 2);
    await page.evaluate(oldFailure => window.release(0, oldFailure ? { error: 'old A error', status: 503 } : { response: { proposal: { ...window.states.a.proposals[0], status: 'approved', approved: true } } }), oldFailure); await page.waitForTimeout(50);
    assert.equal(await reject(page).isDisabled(), true); assert.equal(await select(page).isDisabled(), true); assert.equal(await feedback(page).inputValue(), 'new A basis'); assert.doesNotMatch(await page.locator('.verification-plans').innerText(), /old A error|后端已认可/);
    await page.evaluate(() => window.release(1)); await settle(page); assert.match(await page.locator('.verification-plans').innerText(), /后端已驳回/);
  }
});

test('cancel reflects request versus confirmed or reconciliation state and sends only an empty object', async t => {
  const page = await pageFor(t); await page.evaluate(() => { const row = window.states.a.proposals[0]; row.status = 'generating'; row.proposal = null; row.revision = null; row.current = false; row.actions = { canCancel: true }; }); await refresh(page);
  await button(page, '请求停止提案生成').click(); await settle(page); const request = await page.evaluate(() => window.requests.find(x => x.method === 'POST'));
  assert.deepEqual(request.body, {}); assert.match(request.url, /\/cancel$/); assert.match(await page.locator('.verification-plans').innerText(), /已请求停止提案生成，尚未确认停止/);
  await page.evaluate(() => { window.states.a.proposals[0].status = 'reconciliation_required'; }); await refresh(page); assert.match(await page.locator('.verification-plans').innerText(), /停止或回执状态待核对/); assert.equal(await approve(page).isDisabled(), true);
  await page.evaluate(() => { window.states.a.proposals[0].status = 'cancelled'; }); await refresh(page); assert.match(await page.locator('.verification-plans').innerText(), /已确认取消/);
  assert.doesNotMatch(await page.locator('.verification-plans').innerText(), /已请求停止提案生成，尚未确认停止|停止或回执状态待核对/);
});

test('destroy detaches the panel and late requests cannot publish, report an error or restart polling', async t => {
  const page = await pageFor(t); await page.evaluate(() => { window.holds['GET:a'] = 1; window.late = window.panel.refresh(); }); await page.waitForFunction(() => window.pending.length === 1);
  await page.evaluate(() => window.panel.destroy()); await page.evaluate(() => window.release(0, { error: 'late failure', status: 503 })); await page.evaluate(() => window.late);
  const count = await page.evaluate(() => window.requests.length); await page.waitForTimeout(3100); assert.equal(await page.evaluate(() => window.requests.length), count);
  assert.equal(await page.locator('.verification-plans').count(), 0); assert.deepEqual(await page.evaluate(() => window.errors), []);
});

test('GET before a failing in-flight POST cannot be reused as confirmation or restore old permissions', async t => {
  const page = await pageFor(t); await feedback(page).fill('review basis'); await page.evaluate(() => { window.holds['POST:a'] = 1; }); await approve(page).click(); await page.waitForFunction(() => window.pending.length === 1);
  await refresh(page); await page.evaluate(() => window.release(0, { error: 'unconfirmed approval failure', status: 503 })); await page.getByRole('alert').waitFor({ state: 'visible' });
  assert.equal(await approve(page).isDisabled(), true); assert.equal(await reject(page).isDisabled(), true); assert.equal(await feedback(page).inputValue(), 'review basis');
  await refresh(page); assert.equal(await approve(page).isEnabled(), true); assert.doesNotMatch(await page.locator('.verification-plans').innerText(), /后端已认可当前/);
});

test('definition approval cannot be confirmed against a changed private binding or a historical approval revision', async t => {
  for (const changed of ['binding', 'revision']) {
    const page = await pageFor(t); await feedback(page).fill('same feedback'); await page.evaluate(() => { window.mode.holdConfirmation = true; }); await approve(page).click(); await page.waitForFunction(() => window.pending.length === 1);
    await page.evaluate(changed => { const row = window.states.a.proposals[0]; if (changed === 'binding') row.binding.sourceGeneration++; else row.revision = 'c'.repeat(64); }, changed); await refresh(page);
    assert.doesNotMatch(await page.locator('.verification-plans').innerText(), /后端已认可当前测试定义/); await page.evaluate(() => window.release(0)); await settle(page);
    assert.doesNotMatch(await page.locator('.verification-plans').innerText(), /后端已认可当前测试定义/);
  }
});

test('unknown status and false coverage never enable definition actions, and spec-version changes isolate old draft and requests', async t => {
  const page = await pageFor(t); await feedback(page).fill('old version reason');
  await page.evaluate(() => { window.states.a.proposals[0].status = 'unrecognized_future_state'; }); await refresh(page); assert.equal(await approve(page).isDisabled(), true); assert.equal(await reject(page).isDisabled(), true);
  await page.evaluate(() => { window.states.a = structuredClone(window.initial); window.states.a.proposals[0].executed = true; }); await refresh(page); assert.equal(await propose(page).isDisabled(), true); assert.equal(await approve(page).isDisabled(), true);
  await page.evaluate(() => { window.states.a = structuredClone(window.initial); }); await refresh(page); await page.evaluate(() => { window.holds['POST:a'] = 1; }); await approve(page).click(); await page.waitForFunction(() => window.pending.length === 1);
  await page.evaluate(() => { window.ctx.specRevision = 'e'.repeat(64); }); await refresh(page); assert.equal(await approve(page).isDisabled(), true); assert.equal(await feedback(page).inputValue(), '');
  await page.evaluate(() => { window.ctx.specRevision = 'a'.repeat(64); }); await refresh(page); assert.equal(await feedback(page).inputValue(), 'old version reason');
  await page.evaluate(() => window.release(0, { error: 'old specification request', status: 503 })); await page.waitForTimeout(40); assert.doesNotMatch(await page.locator('.verification-plans').innerText(), /old specification request/);
});

test('a generated proposal arriving while the user types leaves their selected draft, focus and selection intact', async t => {
  const page = await pageFor(t); await consent(page).check(); await page.evaluate(() => { window.holds['POST:a'] = 1; }); await propose(page).click(); await page.waitForFunction(() => window.pending.length === 1);
  await json(page).fill('editing original while generation is pending'); await json(page).focus(); await json(page).evaluate(el => el.setSelectionRange(3, 9));
  await page.evaluate(() => window.release(0)); await settle(page);
  assert.equal(await select(page).inputValue(), 'proposal-1'); assert.equal(await select(page).locator('option').count(), 2); assert.equal(await json(page).inputValue(), 'editing original while generation is pending');
  assert.deepEqual(await json(page).evaluate(el => ({ focused: document.activeElement === el, start: el.selectionStart, end: el.selectionEnd })), { focused: true, start: 3, end: 9 });
});

test('runs within the same project isolate sessions and reject a late GET from the prior run', async t => {
  const page = await pageFor(t); await feedback(page).fill('run A feedback');
  await page.evaluate(() => { window.holds['GET:a'] = 1; window.oldRunRead = window.panel.refresh(); }); await page.waitForFunction(() => window.pending.length === 1);
  await page.evaluate(() => { window.ctx.runId = 'run-b'; for (const row of window.states.b.proposals) { row.projectId = 'project-a'; row.binding.projectId = 'project-a'; } }); await refresh(page);
  assert.equal(await feedback(page).inputValue(), ''); await feedback(page).fill('run B feedback'); await page.evaluate(() => window.release(0, { error: 'old run failure', status: 503 })); await page.evaluate(() => window.oldRunRead);
  assert.equal(await feedback(page).inputValue(), 'run B feedback'); assert.doesNotMatch(await page.locator('.verification-plans').innerText(), /old run failure/);
  await page.evaluate(() => { window.ctx.runId = 'run-a'; }); await refresh(page); assert.equal(await feedback(page).inputValue(), 'run A feedback');
});

for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) test(`manual definition import at ${viewport.width}px preserves failed model history and needs separate approval`, async t => {
  const page = await pageFor(t, viewport);
  await page.evaluate(() => { Object.assign(window.states.a.capabilities, { canPropose: false, canImportDefinition: true, model: '' }); Object.assign(window.states.a.proposals[0], { status: 'failed', proposal: null, revision: null, errorCode: 'invalid_model_response', error: 'old failed attempt' }); });
  await refresh(page); await page.getByText('导入已有测试定义（不调用模型）', { exact: true }).click();
  await importJSON(page).fill('{'); await importFeedback(page).fill('根据已确认需求导入公开验收定义');
  await button(page, '保存为待审阅定义').click(); assert.equal(await page.evaluate(() => window.requests.filter(x => x.method === 'POST').length), 0);
  assert.equal(await importJSON(page).inputValue(), '{');
  const body = JSON.stringify(definition); await importJSON(page).fill(body); await importJSON(page).focus(); await importJSON(page).evaluate(el => el.setSelectionRange(3, 9));
  await refresh(page); assert.deepEqual(await importJSON(page).evaluate(el => [el.selectionStart, el.selectionEnd]), [3, 9]);
  await button(page, '保存为待审阅定义').click(); await page.waitForFunction(() => document.querySelector('select')?.value?.startsWith('manual-'));
  const facts = await page.evaluate(() => ({ posts: window.requests.filter(x => x.method === 'POST'), rows: window.states.a.proposals }));
  assert.equal(facts.posts.length, 1); assert.ok(facts.posts[0].url.endsWith('/import')); assert.deepEqual(Object.keys(facts.posts[0].body).sort(), ['contractRevision', 'feedback', 'proposal']);
  assert.equal(facts.rows[0].status, 'failed'); assert.equal(facts.rows[1].origin, 'manual'); assert.equal(facts.rows[1].approved, false);
  assert.match(await page.locator('.verification-plans').innerText(), /来源：人工导入/); assert.match(await page.locator('.verification-plans').innerText(), /仍待单独审阅和认可/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  const screenshotDir = path.resolve('output/manual-definition-ui'); await mkdir(screenshotDir, { recursive: true }); await page.screenshot({ path: path.join(screenshotDir, `import-${viewport.width}.png`), fullPage: true });
});

test('manual import keeps drafts across reload and an unconfirmed POST never retries itself', async t => {
  const page = await pageFor(t); await page.evaluate(() => { window.states.a.capabilities.canImportDefinition = true; }); await refresh(page);
  await page.getByText('导入已有测试定义（不调用模型）', { exact: true }).click(); await importJSON(page).fill(JSON.stringify(definition)); await importFeedback(page).fill('import reason preserved');
  await page.reload(); await page.waitForFunction(() => window.ready); await page.evaluate(() => { window.states.a.capabilities.canImportDefinition = true; }); await refresh(page);
  await page.getByText('导入已有测试定义（不调用模型）', { exact: true }).click(); assert.equal(await importFeedback(page).inputValue(), 'import reason preserved');
  await page.evaluate(() => { window.mode.postThenFail = true; }); await button(page, '保存为待审阅定义').click();
  await page.waitForFunction(() => window.errors.length > 0); assert.equal(await importFeedback(page).inputValue(), 'import reason preserved');
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.method === 'POST').length), 1);
  await refresh(page); assert.equal(await page.evaluate(() => window.requests.filter(x => x.method === 'POST').length), 1);
  await page.evaluate(() => { window.states.a.capabilities.canImportDefinition = false; }); await refresh(page); assert.equal(await button(page, '保存为待审阅定义').isDisabled(), true);
});

test('plan-bound login recovery waits for the saved draft before allowing further actions', async t => {
  const page = await pageFor(t);
  await page.evaluate(() => {
    window.states.a.proposals = [];
    Object.assign(window.states.a.capabilities, { canRecoverLogin: true, canImportDefinition: true });
    window.holds['POST:a'] = 1;
  });
  await refresh(page);
  await page.waitForFunction(() => window.pending.length === 1);
  assert.equal(await propose(page).isDisabled(), true);
  await page.evaluate(() => { window.mode.holdConfirmation = true; });
  await page.getByText('正在补上测试账号的登录步骤…', { exact: true }).waitFor();
  await page.evaluate(() => window.release(0));
  await page.waitForFunction(() => window.pending.length === 2);
  assert.equal(await approve(page).isVisible(), false);
  assert.equal(await propose(page).isDisabled(), true);
  await page.evaluate(() => window.release(1));
  await page.getByText('已补上测试账号的登录步骤。请核对并认可这份清单。', { exact: true }).waitFor();
  assert.match(await select(page).inputValue(), /^manual-/u);
  assert.equal(await approve(page).isDisabled(), true);
  await feedback(page).fill('已核对浏览器会话的登录步骤');
  assert.equal(await approve(page).isEnabled(), true);
  const result = await page.evaluate(() => ({ posts: window.requests.filter(r => r.method === 'POST'), status: window.states.a.proposals[0].status,
    approved: window.states.a.proposals[0].approved }));
  assert.deepEqual(result, { posts: [{ method: 'POST', url: '/api/projects/project-a/runs/run-a/verification-plans/recover-login',
    body: { contractRevision: d, planRevision: b } }], status: 'draft', approved: false });
});

test('unsupported login recovery shows the reason and leaves manual import available', async t => {
  const page = await pageFor(t, { width: 390, height: 844 });
  await page.evaluate(() => {
    window.states.a.proposals = [];
    Object.assign(window.states.a.capabilities, { canRecoverLogin: true, canImportDefinition: true, canPropose: false });
    window.mode.recoveryReason = '旧清单没有可复用的登录检查。';
  });
  await refresh(page);
  const reason = page.getByText('旧清单没有可复用的登录检查。', { exact: true });
  await reason.waitFor();
  await refresh(page);
  assert.equal(await reason.isVisible(), true);
  await page.getByText('导入已有测试定义（不调用模型）', { exact: true }).click();
  assert.equal(await importJSON(page).isVisible(), true);
  assert.equal(await importJSON(page).isEnabled(), true);
  assert.deepEqual(await page.evaluate(() => window.requests.filter(r => r.method === 'POST').map(r => r.url.split('/').at(-1))), ['recover-login']);
});

test('the proposal panel reports HTTP step overflow only above the limit and opens the failed draft', async t => {
  const page = await pageFor(t, { width: 390, height: 844 });
  await page.evaluate(() => {
    const { capabilities, proposals } = window.states.a;
    Object.assign(capabilities, { canImportDefinition: true, canPropose: false, reason: '测试模型尚未配置。' });
    Object.assign(proposals[0], { origin: 'model', status: 'failed', finishReason: 'stop', errorCode: 'invalid_model_response', proposal: null, revision: null });
    window.mode.diagnostic = { message: '浏览器清单包含冲突的检查目标。', canLoad: true, missing: [], httpSteps: 50, maxHttpSteps: 40 };
  });
  await refresh(page);
  const panel = page.locator('.verification-plans');
  await panel.getByText('浏览器清单包含冲突的检查目标。', { exact: true }).waitFor();
  await panel.getByText(/50 个接口步骤，上限是 40 个/u).waitFor();
  assert.equal(await panel.getByText('测试模型尚未配置。', { exact: true }).isVisible(), true);
  await button(page, '载入失败草案并修改').click();
  await json(page).waitFor({ state: 'visible' });
  assert.equal(await json(page).evaluate(el => el === document.activeElement), true);
  await page.evaluate(() => { window.mode.diagnostic.httpSteps = 40; });
  await button(page, '刷新测试提案').click();
  await panel.getByText('浏览器清单包含冲突的检查目标。', { exact: true }).waitFor();
  assert.doesNotMatch(await panel.innerText(), /40 个接口步骤/u);
  assert.equal(await page.evaluate(() => window.requests.filter(r => r.method === 'POST').length), 0);
});

test('a failed browser scope loads its read-only diagnosis without submitting a model request', async t => {
  const page = await pageFor(t, { width: 390, height: 844 });
  await page.evaluate(() => {
    const { capabilities, proposals } = window.states.a;
    Object.assign(capabilities, { canImportDefinition: true, canPropose: false });
    Object.assign(proposals[0], { origin: 'model', status: 'failed', generationStage: 'browser',
      receiptState: 'saved', finishReason: 'stop', errorCode: 'dependency_verification_coverage_required', proposal: null, revision: null });
    window.mode.diagnostic = { message: '步骤 same-column 的需求没有批准换列验收。', canLoad: false, missing: [] };
  });
  await refresh(page);
  await page.locator('.vp-failure').getByText('步骤 same-column 的需求没有批准换列验收。', { exact: true }).waitFor();
  assert.equal(await button(page, '载入失败草案并修改').isVisible(), false);
  assert.equal(await button(page, '导入已核对的联合清单').isEnabled(), true);
  const requests = await page.evaluate(() => window.requests.filter(r => r.url.endsWith('/repair-draft') || r.method === 'POST'));
  assert.ok(requests.some(r => r.method === 'GET' && r.url.endsWith('/proposal-1/repair-draft')));
  assert.ok(requests.every(r => r.method === 'GET'));
});

test('the current staged failure shows its diagnosis and version-bound recovery above usage details', async t => {
  const page = await pageFor(t, { width: 390, height: 844 });
  await page.evaluate(() => {
    const { capabilities, proposals } = window.states.a;
    Object.assign(capabilities, { canImportDefinition: true, canPropose: false, reason: '当前计划有待核对的清单。' });
    const latest = structuredClone(proposals[0]);
    Object.assign(latest, { id: 'proposal-3', origin: 'model', attempt: 3, status: 'failed', generationStage: 'http', finishReason: 'tool_calls',
      errorCode: 'invalid_model_response', proposal: null, revision: null });
    proposals.push(latest);
    window.mode.diagnostic = { message: 'some-step dependsOn 引用了未生成的接口步骤。', canLoad: false, missing: [] };
    window.mode.automaticRetry = { ...window.ctx, mode: 'generate', proposalId: latest.id, updatedAt: '2026-11-30T10:11:12Z',
      agentRole: 'verification_repair' };
  });
  await refresh(page);
  await select(page).selectOption('proposal-3');
  const title = page.getByRole('heading', { name: '接口验收清单生成未完成', exact: true });
  const failure = page.locator('.vp-failure');
  await failure.getByText(/some-step dependsOn/u).waitFor();
  await failure.getByText(/清单修复 Agent 会依据失败回执和校验反馈/u).waitFor();
  assert.doesNotMatch(await failure.innerText(), /剩余|最多/u);
  assert.equal(await title.isVisible(), true);
  assert.equal(await failure.evaluate(node => (node.compareDocumentPosition(document.querySelector('.vp-budget')) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
  assert.equal(await button(page, '载入失败草案并修改').isVisible(), false);
  assert.equal(await consent(page).isDisabled(), true);
  const retry = button(page, '重试验收清单');
  await retry.click();
  assert.equal(await page.evaluate(() => window.automaticRetries.length === 1 && window.automaticRetries[0].proposalId === 'proposal-3'), true);
  await button(page, '导入已核对的联合清单').click();
  assert.equal(await importJSON(page).evaluate(el => el === document.activeElement), true);
  await select(page).selectOption('proposal-1');
  assert.equal(await retry.isVisible(), false);
  await select(page).selectOption('proposal-3');
  await page.evaluate(() => {
    window.mode.automaticRetry.mode = 'saved';
    window.panel.syncStatus();
  });
  await button(page, '使用已保存清单继续').waitFor();
  assert.equal(await failure.getByText(/清单修复 Agent 会依据失败回执和校验反馈/u).isVisible(), false);
  assert.equal(await page.evaluate(() => window.requests.some(r => r.method === 'POST')), false);
});

test('an unknown request shows reconciliation and exposes neither paid retry nor import as recovery', async t => {
  const page = await pageFor(t);
  await page.evaluate(() => {
    const { capabilities, proposals } = window.states.a;
    Object.assign(capabilities, { canImportDefinition: false, canPropose: false, reason: '该项目有提案或未知回执待协调。' });
    Object.assign(proposals[0], { status: 'reconciliation_required', generationStage: 'http', current: false,
      errorCode: 'model_timeout', receiptState: 'unknown', proposal: null, revision: null });
    window.mode.automaticRetry = { ...window.ctx, mode: 'generate', proposalId: proposals[0].id };
  });
  await refresh(page);
  const failure = page.locator('.vp-failure');
  await failure.getByRole('heading', { name: '验收清单状态待核对', exact: true }).waitFor();
  await failure.getByText(/模型用量可能未知/u).waitFor();
  assert.equal(await button(page, '重试验收清单').isVisible(), false);
  assert.equal(await button(page, '导入已核对的联合清单').isVisible(), false);
  assert.equal(await consent(page).isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => window.requests.filter(r => r.method === 'POST' || r.url.includes('/repair-draft'))), []);
});

test('a server-admitted timeout offers consent only for the bound interrupted repair', async t => {
  const page = await pageFor(t, { width: 390, height: 844 });
  const intent = await page.evaluate(() => {
    const { capabilities, proposals } = window.states.a;
    Object.assign(capabilities, { canImportDefinition: false, canPropose: false });
    const [earlier] = proposals;
    Object.assign(earlier, { origin: 'model', current: false, status: 'reconciliation_required',
      generationStage: 'http', errorCode: 'model_timeout', receiptState: 'not_received', proposal: null, revision: null, active: false });
    const interrupted = { ...earlier, id: 'proposal-2', attempt: 2, active: true,
      agentRole: 'verification_repair', actions: {} };
    proposals.push(interrupted);
    window.mode.automaticRetry = { ...window.ctx, mode: 'replace_interrupted', proposalId: interrupted.id,
      updatedAt: '2026-12-01T04:00:00Z', agentRole: 'verification_repair' };
    return window.mode.automaticRetry;
  });
  await refresh(page);
  const resume = button(page, '继续清单修复');
  assert.equal(await resume.isVisible(), false);
  await select(page).selectOption(intent.proposalId);
  await page.locator('.vp-failure').getByText(/清单请求已超时/u).waitFor();
  await page.locator('.vp-failure').getByText(/新请求独立计量，原请求的用量仍待核对/u).waitFor();
  assert.equal(await consent(page).isDisabled(), true);
  await resume.click();
  assert.deepEqual(await page.evaluate(() => window.automaticRetries), [intent]);
  assert.deepEqual(await page.evaluate(() => window.requests.filter(r => r.method === 'POST')), []);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);

  await page.evaluate(() => { window.mode.canEdit = false; window.panel.syncStatus(); });
  assert.equal(await resume.isVisible(), false);
});

test('dedicated repair shows actual handoff, outcome, and linked failure while ordinary retries keep their labels', async t => {
  const page = await pageFor(t, { width: 390, height: 844 });
  await page.evaluate(() => {
    const { capabilities, proposals } = window.states.a;
    Object.assign(capabilities, { canImportDefinition: false, canPropose: false, reason: '正在准备验收清单。' });
    const [initial] = proposals;
    const ordinary = { ...initial, id: 'proposal-2', attempt: 2, origin: 'model', status: 'failed', generationStage: 'http',
      errorCode: 'invalid_model_response', proposal: null, revision: null, repairOf: initial.id };
    Object.assign(initial, { origin: 'model', status: 'failed', errorCode: 'invalid_model_response', proposal: null, revision: null });
    proposals.push(ordinary, { ...ordinary, id: 'proposal-3', attempt: 3, status: 'generating', current: false, errorCode: null,
      agentRole: 'verification_repair', repairOf: initial.id, actions: { canCancel: true } });
    window.mode.automated = true;
  });
  await refresh(page);
  const panel = page.locator('.verification-plans');
  await panel.getByText('清单修复 Agent 正根据校验反馈修订清单，模型用量按实际记录。', { exact: true }).waitFor();
  assert.equal(await select(page).inputValue(), 'proposal-1');
  assert.match(await select(page).locator('option[value="proposal-2"]').textContent(), /提案生成失败/);
  assert.doesNotMatch(await select(page).locator('option[value="proposal-2"]').textContent(), /清单修复 Agent/);
  assert.match(await select(page).locator('option[value="proposal-3"]').textContent(), /正在修复清单 · 清单修复 Agent/);
  await select(page).selectOption('proposal-3');
  await panel.getByText(/来源：清单修复 Agent · 依据第 1 次失败提案 proposal-1/u).waitFor();
  assert.equal(await approve(page).isDisabled(), true);

  await page.evaluate(() => {
    const repair = window.states.a.proposals[2];
    Object.assign(repair, { status: 'draft', current: true, revision: window.initial.proposals[0].revision,
      proposal: structuredClone(window.initial.proposals[0].proposal), nextGenerationStage: 'browser' });
  });
  await refresh(page);
  assert.match(await select(page).locator('option[value="proposal-3"]').textContent(), /接口清单修复稿已保存 · 清单修复 Agent/);
  assert.equal(await approve(page).isDisabled(), true);

  await page.evaluate(() => {
    const repair = window.states.a.proposals[2];
    Object.assign(repair, { status: 'approved', generationStage: 'browser', approved: true });
  });
  await refresh(page);
  assert.match(await select(page).locator('option[value="proposal-3"]').textContent(), /修复稿已认可（尚未运行） · 清单修复 Agent/);

  await page.evaluate(() => {
    const repair = window.states.a.proposals[2];
    Object.assign(repair, { status: 'failed', generationStage: 'http', current: true, approved: false,
      errorCode: 'invalid_model_response', revision: null, proposal: null });
    window.mode.automated = false;
  });
  await refresh(page);
  await panel.getByRole('heading', { name: '接口验收清单修复未完成', exact: true }).waitFor();
  assert.match(await select(page).locator('option[value="proposal-3"]').textContent(), /清单修复未完成 · 清单修复 Agent/);
  assert.equal(await panel.getByText(/清单修复 Agent 正根据校验反馈/u).isVisible(), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
  assert.deepEqual(await page.evaluate(() => window.requests.filter(request => request.method === 'POST')), []);
});
