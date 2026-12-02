import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64);
const marker = '<img src=x onerror="window.injected=true"><script>window.injected=true</script>';
const fixture = () => ({ current: { revision: a, generation: 1, source: { filename: 'original.md', content: 'original body' } }, versions: [{ revision: a, generation: 1, source: { filename: 'original.md' } }], changes: [], capabilities: { canApply: true } });
const harness = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/source-process.css"></head><body><main style="max-width:1000px;margin:auto"><div id="panel"></div></main><script type="module">
import {createSourceChanges} from '/source-changes.js';
window.ctx={projectId:'a'};window.states={a:${JSON.stringify(fixture())},b:${JSON.stringify(fixture())}};
 window.requests=[];window.errors=[];window.applied=[];window.replans=[];window.holds={};window.pending=[];window.mode={};window.saved=new Map();window.counter=0;
window.release=async(index, options={})=>{const p=window.pending[index];if(options.error){p.reject(Object.assign(new Error(options.error),{status:options.status}));return;}try{p.resolve(options.response??await p.execute());}catch(e){p.reject(e);}};
const api=(url,options={})=>{
 const method=options.method||'GET',pid=decodeURIComponent(url.split('/')[3]),body=options.body?JSON.parse(options.body):null;
 window.requests.push({url,method,body});const snapshot=structuredClone(window.states[pid]);
 const execute=async()=>{
  const state=window.states[pid];
  if(method==='GET'){if(window.mode.getStatus)throw Object.assign(new Error('读取失败，请刷新核对'),{status:window.mode.getStatus});return snapshot;}
  if(url.endsWith('/parse')){if(window.mode.parseStatus)throw Object.assign(new Error('文件解析失败'),{status:window.mode.parseStatus});return {source:window.mode.parsed??{filename:body.filename,content:body.content??'parsed docx'}};}
  if(url.endsWith('/apply')){
   if(window.mode.applyStatus)throw Object.assign(new Error('项目仍忙，请等待安全检查点'),{status:window.mode.applyStatus});
   const id=decodeURIComponent(url.split('/').at(-2)),change=state.changes.find(x=>x.id===id);
   if(window.mode.applyMode==='pending')return {change:structuredClone(change)};
   const result={...change,status:'applied',appliedGeneration:state.current.generation+1};
   if(window.mode.applyMode!=='responseOnly'){Object.assign(change,result);state.current={revision:change.sourceRevision,generation:result.appliedGeneration,source:change.source};state.versions.push(structuredClone(state.current));}
   if(window.mode.applyThenFail)throw Object.assign(new Error('应用已发送，结果不确定'),{status:503});
   if(window.mode.holdConfirmation)window.holds['GET:'+pid]=1;
   return {change:result};
  }
  if(window.mode.postStatus)throw Object.assign(new Error('保存失败，草稿已保留'),{status:window.mode.postStatus});
  const key=pid+':'+body.requestKey;let change=window.saved.get(key);
   if(!change){change={...body,id:'change-'+(++window.counter),projectId:pid,generation:state.current.generation,sourceRevision:window.mode.sourceRevision??'${b}',status:'pending',createdAt:'2026-11-14T00:00:00Z',draft:{reason:body.reason,kind:body.kind,changes:{blocks:[{type:'modify',oldStartLine:1,newStartLine:1,removed:state.current.source.content,added:body.source.content}]},impact:{requiresMigrationReview:true}}};window.saved.set(key,change);state.changes.push(change);}
  if(window.mode.saveThenFail){window.mode.saveThenFail=false;throw new TypeError('连接中断，结果不确定');}
  return {change:structuredClone(change)};
 };
 const key=method+':'+pid;if(window.holds[key]){window.holds[key]--;return new Promise((resolve,reject)=>window.pending.push({url,method,body,execute,resolve,reject}));}
 return execute();
};
 window.panel=createSourceChanges({api,getContext:()=>window.ctx,onApplied:x=>{window.applied.push(structuredClone(x));if(window.mode.callbackFails)return Promise.reject(new Error('parent refresh failed'));},onReplan:x=>window.replans.push(structuredClone(x)),onError:e=>window.errors.push(e.message)});
await window.panel.mount(document.querySelector('#panel'));window.ready=true;
</script></body></html>`;
let browser, server, address;
before(async () => {
  const files = ['source-changes.js', 'source-change-text.js', 'source-change-view.js', 'source-process.css'];
  const entries = await Promise.all(files.map(async name => ['/' + name, await readFile(new URL('../public/' + name, import.meta.url))]));
  const assets = new Map(entries);
  server = http.createServer((req, res) => {
    const asset = assets.get(req.url);
    res.writeHead(200, { 'Content-Type': asset ? req.url.endsWith('.css') ? 'text/css' : 'text/javascript' : 'text/html; charset=utf-8' });
    res.end(asset ?? harness);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); address = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ channel: 'msedge', headless: true });
});
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)); });
async function pageFor(t, viewport = { width: 1440, height: 1000 }) {
  const page = await browser.newPage({ viewport }), errors = [];
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message)); page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  t.after(async () => { assert.deepEqual(errors, [], 'browser console must stay clean'); await page.close(); });
  await page.goto(address); await page.waitForFunction(() => window.ready); return page;
}
const panel = page => page.locator('.source-changes');
const button = (page, name) => panel(page).getByRole('button', { name, exact: true });
const body = page => panel(page).getByLabel('需求正文', { exact: true });
const reason = page => panel(page).getByLabel('变更原因', { exact: true });
const alert = page => panel(page).getByRole('alert');
const refresh = page => page.evaluate(() => window.panel.refresh());
const currentText = page => panel(page).locator('.sc-band').innerText();
const saveButton = page => button(page, '保存为待应用变更');
const apply = page => button(page, '应用为新需求版本');
const replan = page => button(page, '重新规划');
const requireUnavailable = async control => assert.ok(!await control.isVisible() || await control.isDisabled());
async function openDraft(page) {
  if (await body(page).isVisible()) return;
  if (await button(page, '编辑需求').isVisible()) { await button(page, '编辑需求').click(); return; }
  if (await button(page, '继续编辑').isVisible()) { await button(page, '继续编辑').click(); return; }
  await button(page, '本次变更').click();
  const back = panel(page).getByRole('button', { name: /^(编辑草稿|返回编辑|编辑下一版)$/u });
  if (await back.isVisible()) await back.click();
}
async function edit(page, content = 'changed body') {
  await openDraft(page);
  if (!await body(page).isVisible()) await button(page, '直接修改需求').click();
  await body(page).fill(content); await reason(page).fill('new requirement');
}
async function save(page) {
  if (!await saveButton(page).isVisible()) await button(page, '核对本次改动').click();
  await saveButton(page).click();
}
async function saved(page) {
  await panel(page).getByRole('heading', { name: '变更已保存', exact: true }).waitFor();
}
async function record(page, id, archived = false) {
  await button(page, '版本记录').click();
  const row = panel(page).locator('[data-source-change-id]').filter({ has: page.getByRole('button', { name: '核对变更', exact: true, includeHidden: true }) });
  if (archived) {
    const details = panel(page).getByText('查看已应用的记录', { exact: true });
    if (!await details.evaluate(el => el.parentElement.open)) await details.click();
  }
  await row.and(panel(page).locator('[data-source-change-id="' + id + '"]')).getByRole('button', { name: '核对变更' }).click();
}
async function chooseFile(page, file) {
  const input = panel(page).getByLabel('选择需求文件');
  if (!await input.isVisible()) await panel(page).getByText('导入或修改文件名', { exact: true }).click();
  await input.setInputFiles(file);
  return input;
}
async function fillFeature(page, title = '资源筛选') {
  await panel(page).getByLabel('功能名称', { exact: true }).fill(title);
  await panel(page).getByLabel('功能说明', { exact: true }).fill('用户可以按资源类型筛选。');
  await panel(page).getByLabel('功能验收条件（每行一条）').fill('按条件筛出资源\n清除后恢复全部结果');
}

test('save keeps the exact request contract and treats differences and migration notices as text', async t => {
  const page = await pageFor(t);
  await edit(page, marker); await panel(page).getByLabel('变更分类').selectOption('workflow');
  await button(page, '核对本次改动').click();
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.method === 'POST').length), 0);
  await save(page); await saved(page);
  const sent = await page.evaluate(() => window.requests.find(x => x.method === 'POST'));
  assert.equal(sent.url, '/api/projects/a/changes');
  assert.deepEqual(Object.keys(sent.body).sort(), ['baseRevision', 'kind', 'reason', 'requestKey', 'source']);
  assert.equal(sent.body.baseRevision, a); assert.deepEqual(sent.body.source, { filename: 'original.md', content: marker }); assert.equal(sent.body.kind, 'workflow');
  assert.match(sent.body.requestKey, /^[a-z0-9-]+$/u); assert.equal(await page.evaluate(() => window.applied.length), 0);
  assert.match(await currentText(page), /v1.*当前生效.*待应用/su);
  await panel(page).getByText('查看回归与迁移说明', { exact: true }).click();
  assert.match(await panel(page).innerText(), /旧验证结论不可复用.*迁移/su);
  assert.equal(await panel(page).locator('img, script').count(), 0); assert.equal(await page.evaluate(() => window.injected), undefined);
  assert.equal(await body(page).inputValue(), marker); assert.equal(await apply(page).isEnabled(), true);
});

test('only drafts missing baseGeneration inherit it from the matching current revision', async t => {
  const page = await pageFor(t);
  await page.evaluate(() => sessionStorage.setItem('taskflow.sourceChanges.a', JSON.stringify({
    filename: 'original.md', content: 'edited body', reason: '补充说明', kind: 'other', baseRevision: 'a'.repeat(64), selectedId: ''
  })));
  await page.reload(); await page.waitForFunction(() => window.ready);
  assert.equal(await button(page, '核对本次改动').isEnabled(), true);
  await page.evaluate(async () => { window.states.a.current.generation = 2; await window.panel.refresh(); });
  assert.equal(await body(page).inputValue(), 'edited body');
  assert.equal(await button(page, '核对本次改动').isDisabled(), true);
  assert.match(await currentText(page), /草稿基线已过期/u);
});

test('400, 409 and 503 preserve input and the same-body request key; edits create a new key', async t => {
  const page = await pageFor(t); await edit(page); let key;
  for (const status of [400, 409, 503]) {
    await page.evaluate(value => { window.mode.postStatus = value; }, status); await save(page); await alert(page).waitFor();
    const request = await page.evaluate(() => window.requests.filter(x => x.method === 'POST').at(-1));
    if (key) assert.equal(request.body.requestKey, key);
    key = request.body.requestKey;
    assert.equal(await body(page).inputValue(), 'changed body'); assert.equal(await reason(page).inputValue(), 'new requirement');
    assert.equal(await page.evaluate(() => window.states.a.current.revision), a);
  }
  await page.evaluate(() => { window.mode.postStatus = 0; }); await save(page); await saved(page);
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.method === 'POST').at(-1).body.requestKey), key);
  await edit(page, 'another body'); await save(page); await saved(page);
  const requests = await page.evaluate(() => window.requests.filter(x => x.method === 'POST'));
  assert.notEqual(requests.at(-1).body.requestKey, key); assert.equal(await page.evaluate(() => window.states.a.changes.length), 2);
});

test('uncertain saves reuse the same key after refresh and reload', async t => {
  const page = await pageFor(t); await edit(page);
  await page.evaluate(() => { window.mode.saveThenFail = true; }); await save(page); await alert(page).waitFor();
  assert.match(await panel(page).innerText(), /保存结果待核对/u);
  const key = await page.evaluate(() => window.requests.find(x => x.method === 'POST').body.requestKey);
  await refresh(page); await button(page, '版本记录').click();
  assert.equal(await panel(page).locator('[data-source-change-id]').count(), 1);
  await page.reload(); await page.waitForFunction(() => window.ready); assert.equal(await body(page).inputValue(), 'changed body');
  await openDraft(page); await save(page); await saved(page);
  assert.equal(await page.evaluate(() => window.requests.find(x => x.method === 'POST').body.requestKey), key);
  await openDraft(page); await save(page); await saved(page);
  assert.equal(await page.evaluate(() => window.states.a.changes.length), 1);
});

test('apply requires matching GET evidence and a busy checkpoint preserves pending', async t => {
  const page = await pageFor(t); await edit(page); await save(page); await saved(page);
  for (const mode of ['pending', 'responseOnly']) {
    await page.evaluate(value => { window.mode.applyMode = value; }, mode); await apply(page).click(); await alert(page).waitFor();
    assert.equal(await page.evaluate(() => window.applied.length), 0);
    assert.equal(await page.evaluate(() => window.states.a.current.revision), a); assert.equal(await apply(page).isEnabled(), true);
  }
  await page.evaluate(() => { window.mode.applyMode = ''; window.mode.applyStatus = 409; });
  await apply(page).click(); await alert(page).waitFor();
  assert.match(await alert(page).innerText(), /安全检查点/u); assert.equal(await body(page).inputValue(), 'changed body');
  assert.match(await currentText(page), /v1.*当前生效/su);
  await page.evaluate(() => { window.mode.applyStatus = 0; }); await apply(page).click();
  await panel(page).getByRole('heading', { name: '需求版本 v2 已生效' }).waitFor();
  const sent = await page.evaluate(() => window.requests.filter(x => x.url.endsWith('/apply')).at(-1));
  assert.deepEqual(sent.body, { baseRevision: a, generation: 1 }); assert.equal(await page.evaluate(() => window.applied.length), 1);
  assert.equal(await apply(page).isVisible(), false);
});

test('stale drafts preserve text and saving and application fail closed without exact current capabilities', async t => {
  const page = await pageFor(t); await edit(page); await save(page); await saved(page);
  await page.evaluate(async revision => {
    window.states.a.versions[0].source.content = 'original body';
    window.states.a.current = { revision, generation: 2, source: { filename: 'new.md', content: 'new current text' } };
    await window.panel.refresh();
  }, c);
  assert.equal(await apply(page).isDisabled(), true);
  await openDraft(page); assert.equal(await body(page).inputValue(), 'changed body');
  assert.equal(await button(page, '核对本次改动').isDisabled(), true);
  await button(page, '对照新旧版本').click(); assert.match(await panel(page).locator('.sc-note.sc-warning').innerText(), /new current text/u);
  await button(page, '基于当前版本重新编辑').click();
  assert.equal(await body(page).inputValue(), 'new current text');
  await panel(page).getByText('查看保留的旧草稿', { exact: true }).click(); assert.match(await panel(page).innerText(), /changed body/u);
  await page.evaluate(async () => {
    const state = window.states.a;
    Object.assign(state.changes[0], { baseRevision: state.current.revision, generation: state.current.generation });
    await window.panel.refresh();
  });
  await record(page, 'change-1'); assert.equal(await apply(page).isEnabled(), true);
  for (const capability of [undefined, { canApply: 'true' }]) {
    await page.evaluate(async value => { window.states.a.capabilities = value; await window.panel.refresh(); }, capability);
    assert.equal(await apply(page).isDisabled(), true);
  }
  await page.evaluate(async () => { window.states.a = { changes: [], versions: {} }; await window.panel.refresh(); });
  assert.equal(await panel(page).locator('.sc-work').first().isVisible(), false);
  assert.match(await panel(page).innerText(), /尚未取得当前需求/u);
});

test('polling preserves focus, selection, file disclosure and drafts on desktop and 390px', async t => {
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    const page = await pageFor(t, viewport); await edit(page, 'a precise edited document');
    const files = panel(page).getByText('导入或修改文件名', { exact: true }); await files.click(); await body(page).focus();
    await body(page).evaluate(el => { el.setSelectionRange(2, 9); window.savedTextarea = el; });
    await refresh(page); await page.waitForTimeout(3100);
    assert.deepEqual(await body(page).evaluate(el => [el === window.savedTextarea, document.activeElement === el, el.selectionStart, el.selectionEnd]), [true, true, 2, 9]);
    assert.equal(await files.evaluate(el => el.parentElement.open), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const dir = new URL('../output/verification/source-changes-panel/', import.meta.url); await mkdir(dir, { recursive: true });
    await panel(page).screenshot({ path: fileURLToPath(new URL(String(viewport.width) + '.png', dir)) });
    await page.reload(); await page.waitForFunction(() => window.ready);
    assert.equal(await body(page).inputValue(), 'a precise edited document'); assert.equal(await reason(page).inputValue(), 'new requirement');
  }
});

test('file parsing is isolated from draft replacement and rejects parser errors and in-flight edits', async t => {
  const page = await pageFor(t); await edit(page, 'keep old text');
  await chooseFile(page, { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('imported text') });
  await button(page, '解析文件').click(); await button(page, '确认导入到草稿').waitFor();
  assert.equal(await body(page).inputValue(), 'keep old text'); await button(page, '确认导入到草稿').click();
  assert.equal(await body(page).inputValue(), 'imported text');
  assert.deepEqual(await page.evaluate(() => window.requests.find(x => x.url.endsWith('/parse')).body), { filename: 'notes.txt', content: 'imported text' });
  assert.equal(await page.evaluate(() => window.states.a.changes.length), 0);
  await page.evaluate(() => { window.mode.parseStatus = 400; });
  await chooseFile(page, { name: 'bad.docx', mimeType: 'application/octet-stream', buffer: Buffer.from('bad zip') });
  await button(page, '解析文件').click(); await alert(page).waitFor();
  assert.equal(await body(page).inputValue(), 'imported text');
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.url.endsWith('/parse')).at(-1).body.fileBase64), Buffer.from('bad zip').toString('base64'));
  await page.evaluate(() => { window.mode.parseStatus = 0; window.holds['POST:a'] = 1; });
  await button(page, '解析文件').click(); await page.waitForFunction(() => window.pending.length === 1);
  await body(page).fill('newer typed text'); await page.evaluate(() => window.release(0)); await alert(page).waitFor();
  assert.match(await alert(page).innerText(), /原草稿已保留/u); assert.equal(await body(page).inputValue(), 'newer typed text');
  const count = await page.evaluate(() => window.requests.filter(x => x.method === 'POST').length);
  await chooseFile(page, { name: 'large.docx', mimeType: 'application/octet-stream', buffer: Buffer.alloc(3 * 1024 * 1024 + 1) });
  await button(page, '解析文件').click(); await alert(page).waitFor();
  assert.match(await alert(page).innerText(), /3 MiB/u);
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.method === 'POST').length), count);
});

test('old project requests cannot replace or unlock a new project action', async t => {
  for (const failure of [false, true]) {
    const page = await pageFor(t); await edit(page, 'A draft');
    await page.evaluate(() => { window.holds['POST:a'] = 1; }); await save(page); await page.waitForFunction(() => window.pending.length === 1);
    await page.evaluate(async () => { window.ctx.projectId = 'b'; await window.panel.refresh(); });
    await edit(page, 'B draft'); await page.evaluate(() => { window.holds['POST:b'] = 1; }); await save(page); await page.waitForFunction(() => window.pending.length === 2);
    await page.evaluate(value => window.release(0, value ? { error: 'old A failure', status: 409 } : {}), failure);
    assert.equal(await body(page).inputValue(), 'B draft'); assert.equal(await button(page, '正在保存…').isDisabled(), true);
    assert.equal(await alert(page).isVisible(), false);
    await page.evaluate(() => window.release(1)); await saved(page);
    await page.evaluate(async () => { window.ctx.projectId = 'a'; await window.panel.refresh(); });
    assert.equal(await body(page).inputValue(), 'A draft');
    const posts = await page.evaluate(() => window.requests.filter(x => x.method === 'POST'));
    assert.equal(posts.length, 2); assert.equal(posts[1].url, '/api/projects/b/changes');
  }
});

test('late GETs cannot overwrite an ABA project switch or render after destroy', async t => {
  const page = await pageFor(t);
  await page.evaluate(() => { window.holds['GET:a'] = 1; window.oldRefresh = window.panel.refresh(); });
  await page.waitForFunction(() => window.pending.length === 1);
  await page.evaluate(async revision => {
    window.ctx.projectId = 'b'; await window.panel.refresh();
    window.states.a.current = { revision, generation: 4, source: { filename: 'A newest.md', content: 'A newest' } };
    window.ctx.projectId = 'a'; await window.panel.refresh();
  }, c);
  await page.evaluate(async () => { await window.release(0); await window.oldRefresh; });
  assert.equal(await body(page).inputValue(), 'original body'); assert.match(await currentText(page), /v4.*A newest.md/su);
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.method === 'GET').length), 4);
  await page.evaluate(async () => { window.ctx = {}; await window.panel.refresh(); });
  assert.match(await panel(page).innerText(), /请先选择项目/u); assert.equal(await panel(page).locator('textarea.sc-source').isVisible(), false);
  await page.evaluate(async () => { window.ctx.projectId = 'a'; await window.panel.refresh(); window.holds['GET:a'] = 1; window.last = window.panel.refresh(); });
  await page.waitForFunction(() => window.pending.length === 2);
  await page.evaluate(async () => { window.panel.destroy(); await window.release(1); await window.last; });
  assert.equal(await panel(page).count(), 0); assert.equal(await page.evaluate(() => window.applied.length), 0);
});

test('old save response does not affect a new request after A → B → A', async t => {
  const page = await pageFor(t); await edit(page, 'first A');
  await page.evaluate(() => { window.holds['POST:a'] = 1; }); await save(page); await page.waitForFunction(() => window.pending.length === 1);
  const oldKey = await page.evaluate(() => window.pending[0].body.requestKey);
  await page.evaluate(async () => { window.ctx.projectId = 'b'; await window.panel.refresh(); window.ctx.projectId = 'a'; await window.panel.refresh(); });
  assert.equal(await body(page).inputValue(), 'first A'); assert.match(await currentText(page), /保存结果待核对/u);
  await body(page).fill('second A'); await page.evaluate(() => { window.holds['POST:a'] = 1; }); await save(page);
  await page.waitForFunction(() => window.pending.length === 2);
  assert.notEqual(await page.evaluate(() => window.pending[1].body.requestKey), oldKey);
  await page.evaluate(() => window.release(0, { error: 'old epoch A error', status: 503 }));
  assert.equal(await body(page).inputValue(), 'second A'); assert.equal(await button(page, '正在保存…').isDisabled(), true);
  assert.equal(await alert(page).isVisible(), false); assert.equal(await page.evaluate(() => window.errors.length), 0);
  await page.evaluate(() => window.release(1)); await saved(page);
});

test('applied, interrupted, in-doubt and unrecognized changes remain readable and cannot be applied', async t => {
  const page = await pageFor(t); await edit(page); await save(page); await saved(page);
  await page.evaluate(async value => {
    const state = window.states.a, source = state.changes[0];
    state.changes = ['applied', 'apply_interrupted', 'applying', 'unrecognized'].map((status, index) => ({
      ...source, id: 'history-' + index, status, error: status === 'apply_interrupted' ? value : null
    }));
    state.capabilities = { canApply: false, reason: '执行尚未确认停止，当前不可应用' };
    await window.panel.refresh();
  }, marker);
  for (const [index, label] of ['已应用', '应用中断', '应用结果待核对', '状态待核对'].entries()) {
    await record(page, 'history-' + index, index === 0);
    assert.match(await panel(page).locator('.sc-review').innerText(), new RegExp(label, 'u'));
    assert.equal(await apply(page).isVisible(), false);
  }
  assert.equal(await panel(page).locator('img').count(), 0); assert.match(await panel(page).innerText(), /执行尚未确认停止/u);
  await openDraft(page);
  await chooseFile(page, { name: 'contract.docx', mimeType: 'application/octet-stream', buffer: Buffer.from('docx bytes') });
  await button(page, '解析文件').click(); await button(page, '确认导入到草稿').click();
  assert.equal(await body(page).inputValue(), 'parsed docx');
  assert.equal(await panel(page).getByLabel('需求文件名', { exact: true }).inputValue(), 'contract.docx');
  assert.equal(await page.evaluate(() => window.applied.length), 0);
});

test('failed reads withdraw permission and an older same-project GET cannot restore it', async t => {
  const page = await pageFor(t); await edit(page); await save(page); await saved(page);
  await page.evaluate(() => { window.mode.getStatus = 503; }); await refresh(page);
  assert.equal(await apply(page).isDisabled(), true); assert.equal(await body(page).inputValue(), 'changed body');
  await page.evaluate(() => { window.mode.getStatus = 0; }); await refresh(page); assert.equal(await apply(page).isEnabled(), true);
  await page.evaluate(() => { window.holds['GET:a'] = 1; window.oldRead = window.panel.refresh(); });
  await page.waitForFunction(() => window.pending.length === 1);
  await page.evaluate(async revision => {
    window.states.a.current = { revision, generation: 8, source: { filename: 'latest.md', content: 'latest text' } }; await window.panel.refresh();
  }, c);
  await page.evaluate(async () => { await window.release(0); await window.oldRead; });
  assert.match(await currentText(page), /v8.*latest.md/su); assert.equal(await apply(page).isDisabled(), true);
});

test('an abandoned apply response cannot notify the selected project', async t => {
  const page = await pageFor(t); await edit(page); await save(page); await saved(page);
  await page.evaluate(() => { window.holds['POST:a'] = 1; }); await apply(page).click(); await page.waitForFunction(() => window.pending.length === 1);
  await page.evaluate(async () => { window.ctx.projectId = 'b'; await window.panel.refresh(); }); await edit(page, 'keep B input');
  await page.evaluate(() => window.release(0));
  assert.equal(await body(page).inputValue(), 'keep B input'); assert.equal(await page.evaluate(() => window.applied.length), 0);
  assert.equal(await page.evaluate(() => window.states.b.current.revision), a); assert.equal(await button(page, '核对本次改动').isEnabled(), true);
  assert.equal(await alert(page).isVisible(), false);
  await page.evaluate(async () => { window.ctx.projectId = 'a'; await window.panel.refresh(); });
  assert.equal(await page.evaluate(() => window.applied.length), 0);
});

test('newer GET confirms once and a late apply-owned GET does not clear a subsequent write', async t => {
  const page = await pageFor(t); await edit(page); await save(page); await saved(page);
  await page.evaluate(() => { window.mode.holdConfirmation = true; }); await apply(page).click(); await page.waitForFunction(() => window.pending.length === 1);
  await refresh(page);
  assert.equal(await page.evaluate(() => window.applied.length), 1);
  await panel(page).getByRole('heading', { name: '需求版本 v2 已生效' }).waitFor();
  await edit(page, 'subsequent draft'); await page.evaluate(() => { window.holds['POST:a'] = 1; });
  await save(page); await page.waitForFunction(() => window.pending.length === 2);
  await page.evaluate(() => window.release(0));
  assert.equal(await button(page, '正在保存…').isDisabled(), true); assert.equal(await body(page).inputValue(), 'subsequent draft');
  assert.equal(await alert(page).isVisible(), false); assert.deepEqual(await page.evaluate(() => window.errors), []);
  await page.evaluate(() => window.release(1)); await saved(page); await refresh(page);
  assert.equal(await page.evaluate(() => window.applied.length), 1);
});

test('unknown apply stays unresolved until exact project, change, baseline, revision and generation match', async t => {
  const page = await pageFor(t); await edit(page); await save(page); await saved(page);
  await page.evaluate(() => { window.mode.applyThenFail = true; }); await apply(page).click(); await alert(page).waitFor();
  assert.equal(await apply(page).isVisible(), false); assert.equal(await button(page, '核对应用结果').isVisible(), true);
  assert.equal(await page.evaluate(() => window.applied.length), 0);
  for (const mismatch of ['projectId', 'id', 'baseRevision', 'generation', 'sourceRevision', 'appliedGeneration', 'currentRevision', 'currentGeneration']) {
    await page.evaluate(key => {
      const state = window.states.a; window.restoreState = structuredClone(state);
      if (key === 'currentRevision') state.current.revision = 'c'.repeat(64);
      else if (key === 'currentGeneration') state.current.generation = 9;
      else state.changes[0][key] = ({ projectId: 'b', id: 'other-change', baseRevision: 'c'.repeat(64), generation: 8, sourceRevision: 'c'.repeat(64), appliedGeneration: 9 })[key];
    }, mismatch);
    await refresh(page); assert.equal(await page.evaluate(() => window.applied.length), 0, mismatch);
    await page.evaluate(() => { window.states.a = window.restoreState; });
  }
  await refresh(page); assert.equal(await page.evaluate(() => window.applied.length), 1); assert.equal(await alert(page).isVisible(), false);
  await refresh(page); assert.equal(await page.evaluate(() => window.applied.length), 1);
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.url.endsWith('/apply')).length), 1);
});

test('parent callback failure preserves confirmation and cannot notify twice', async t => {
  const page = await pageFor(t); await edit(page); await save(page); await saved(page);
  await page.evaluate(() => { window.mode.callbackFails = true; }); await apply(page).click(); await alert(page).waitFor();
  assert.match(await alert(page).innerText(), /需求已应用/u);
  assert.equal(await page.evaluate(() => window.states.a.changes[0].status), 'applied');
  await refresh(page); assert.equal(await page.evaluate(() => window.applied.length), 1);
  await requireUnavailable(apply(page));
});

test('feature append preserves earlier text, rejects duplicate blocks, and survives project switches and reload', async t => {
  const page = await pageFor(t); await edit(page, 'earlier edits');
  await button(page, '新增功能').click(); await fillFeature(page);
  await panel(page).getByText('查看这次追加的内容', { exact: true }).click();
  assert.match(await panel(page).getByLabel('功能追加预览').innerText(), /按条件筛出资源/u);
  await panel(page).getByText('查看加入后的完整正文', { exact: true }).click();
  assert.match(await panel(page).locator('.sc-feature details[open] pre:visible').last().innerText(), /^earlier edits[\s\S]+按条件筛出资源/u);
  assert.equal(await body(page).inputValue(), 'earlier edits');
  await button(page, '加入需求草稿').click();
  const merged = await body(page).inputValue(); assert.match(merged, /^earlier edits\n\n## 新增功能：资源筛选/u);
  await button(page, '填写另一个功能').click(); await fillFeature(page);
  assert.equal(await button(page, '加入需求草稿').isDisabled(), true);
  assert.match(await panel(page).locator('.sc-feature').innerText(), /相同内容已在本地草稿/u);
  await page.evaluate(async () => { window.ctx.projectId = 'b'; await window.panel.refresh(); window.ctx.projectId = 'a'; await window.panel.refresh(); });
  assert.equal(await panel(page).getByLabel('功能名称').inputValue(), '资源筛选');
  await page.reload(); await page.waitForFunction(() => window.ready);
  assert.equal(await body(page).inputValue(), merged); assert.equal(await button(page, '加入需求草稿').isDisabled(), true);
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.method === 'POST').length), 0);
});

test('feature save, apply and replan are separate and tied to confirmed versions', async t => {
  const page = await pageFor(t); await openDraft(page); await button(page, '新增功能').click();
  await fillFeature(page); await button(page, '加入需求草稿').click();
  await requireUnavailable(apply(page)); await requireUnavailable(replan(page));
  await page.evaluate(() => { window.holds['POST:a'] = 1; }); await save(page); await page.waitForFunction(() => window.pending.length === 1);
  await requireUnavailable(apply(page)); assert.match(await currentText(page), /v1.*当前生效/su);
  await page.evaluate(() => window.release(0)); await saved(page);
  await requireUnavailable(replan(page));
  await page.evaluate(() => { window.mode.applyMode = 'responseOnly'; }); await apply(page).click(); await alert(page).waitFor();
  await requireUnavailable(replan(page)); assert.equal(await page.evaluate(() => window.applied.length), 0);
  await page.evaluate(() => { window.mode.applyMode = ''; }); await apply(page).click(); await replan(page).waitFor();
  assert.equal(await page.evaluate(() => window.replans.length), 0); await replan(page).click();
  assert.deepEqual(await page.evaluate(() => window.replans), [{ projectId: 'a', changeId: 'change-1', revision: b, generation: 2 }]);
});

test('oversized and obsolete feature drafts preserve fields and cannot append', async t => {
  const page = await pageFor(t); await edit(page, 'a'.repeat(99990)); await button(page, '新增功能').click(); await fillFeature(page);
  assert.equal(await button(page, '加入需求草稿').isDisabled(), true); assert.match(await panel(page).locator('.sc-feature').innerText(), /100,000/u);
  await page.evaluate(async revision => {
    window.states.a.current = { revision, generation: 2, source: { filename: 'new.md', content: 'new live' } };
    await window.panel.refresh();
  }, c);
  assert.equal(await button(page, '加入需求草稿').isDisabled(), true); assert.equal(await panel(page).getByLabel('功能名称').inputValue(), '资源筛选');
  await button(page, '基于当前版本重新编辑').click();
  assert.equal(await body(page).inputValue(), 'new live'); assert.equal(await button(page, '加入需求草稿').isEnabled(), true);
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.method === 'POST').length), 0);
});

test('the applied version does not authorize replan for a new unfinished feature', async t => {
  const page = await pageFor(t); await edit(page); await save(page); await saved(page); await apply(page).click(); await replan(page).waitFor();
  await button(page, '编辑下一版').click(); await button(page, '新增功能').click(); await fillFeature(page, '功能B');
  await requireUnavailable(replan(page)); await requireUnavailable(apply(page));
  assert.equal(await button(page, '核对本次改动').isDisabled(), true);
  await button(page, '加入需求草稿').click();
  assert.match(await body(page).inputValue(), /^changed body\n\n## 新增功能：功能B/u);
  await page.evaluate(revision => { window.mode.sourceRevision = revision; }, c);
  await save(page); await saved(page); await apply(page).click(); await replan(page).waitFor();
  await refresh(page); assert.equal(await replan(page).isEnabled(), true);
  await edit(page, 'another unsaved source'); await requireUnavailable(replan(page)); await refresh(page); await requireUnavailable(replan(page));
  assert.equal(await page.evaluate(() => window.replans.length), 0);
});

test('feature mode applies only the matching saved record, with strict checkpoint permission', async t => {
  const page = await pageFor(t); await edit(page, 'previous A'); await save(page); await saved(page);
  assert.equal(await apply(page).isEnabled(), true);
  await openDraft(page); await button(page, '新增功能').click(); await fillFeature(page, 'pending B');
  await record(page, 'change-1'); assert.equal(await apply(page).isDisabled(), true);
  assert.match(await panel(page).locator('.sc-review').innerText(), /当前功能尚未保存到所选变更/u);
  await apply(page).dispatchEvent('click');
  await page.evaluate(async () => { window.ctx.projectId = 'b'; await window.panel.refresh(); window.ctx.projectId = 'a'; await window.panel.refresh(); });
  await openDraft(page); await button(page, '加入需求草稿').click(); const merged = await body(page).inputValue();
  await page.evaluate(revision => { window.mode.sourceRevision = revision; }, c);
  await save(page); await saved(page);
  await record(page, 'change-1'); assert.equal(await apply(page).isDisabled(), true); await apply(page).dispatchEvent('click');
  await record(page, 'change-2'); assert.equal(await apply(page).isEnabled(), true);
  const originalReason = await reason(page).inputValue();
  await openDraft(page); await reason(page).fill('changed reason'); await record(page, 'change-2'); assert.equal(await apply(page).isDisabled(), true);
  await openDraft(page); await reason(page).fill(originalReason); await record(page, 'change-2'); assert.equal(await apply(page).isEnabled(), true);
  await page.evaluate(async () => { window.states.a.capabilities = { canApply: false }; await window.panel.refresh(); });
  assert.equal(await apply(page).isDisabled(), true); await apply(page).dispatchEvent('click');
  await page.evaluate(async () => { window.states.a.capabilities = { canApply: true }; await window.panel.refresh(); });
  await apply(page).click(); await replan(page).waitFor();
  assert.deepEqual(await page.evaluate(() => window.requests.filter(x => x.url.endsWith('/apply')).map(x => x.url)), ['/api/projects/a/changes/change-2/apply']);
  assert.equal(await page.evaluate(() => window.states.a.current.source.content), merged);
});

test('feature mode switches to merged text without losing content or entering the save step', async t => {
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    const page = await pageFor(t, viewport); await edit(page, '保留已有正文与未保存修改');
    await button(page, '新增功能').click(); assert.equal(await body(page).isVisible(), false);
    await fillFeature(page, '资源收藏'); await button(page, '加入需求草稿').click();
    assert.match(await panel(page).locator('.sc-feature').innerText(), /功能已加入草稿/u);
    assert.equal(await panel(page).getByRole('button', { name: '填写另一个功能' }).evaluate(el => document.activeElement === el), true);
    assert.equal(await page.evaluate(() => window.requests.filter(x => x.method === 'POST').length), 0);
    const merged = await body(page).inputValue();
    await button(page, '打开合并后的正文').click(); await body(page).fill(merged + '\n手动补充边界');
    await button(page, '新增功能').click(); assert.equal(await body(page).isVisible(), false);
    await refresh(page); await page.reload(); await page.waitForFunction(() => window.ready);
    assert.equal(await body(page).isVisible(), false);
    await button(page, '直接修改需求').click();
    assert.equal(await body(page).inputValue(), merged + '\n手动补充边界');
    assert.equal(await panel(page).getByLabel('功能名称').inputValue(), '资源收藏');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
});

test('an unfinished feature survives direct source save but cannot reuse its applied record', async t => {
  const page = await pageFor(t); await openDraft(page); await button(page, '新增功能').click(); await fillFeature(page, '尚未加入的功能B');
  await edit(page, '直接修改的完整正文C'); await save(page); await saved(page); await requireUnavailable(replan(page));
  await apply(page).click(); await replan(page).waitFor(); await openDraft(page); await button(page, '新增功能').click();
  await requireUnavailable(replan(page)); await requireUnavailable(apply(page));
  assert.equal(await panel(page).getByLabel('功能名称').inputValue(), '尚未加入的功能B');
  assert.equal(await body(page).inputValue(), '直接修改的完整正文C');
  await page.reload(); await page.waitForFunction(() => window.ready);
  assert.equal(await panel(page).locator('.sc-feature').isVisible(), true);
  assert.equal(await panel(page).getByLabel('功能名称').inputValue(), '尚未加入的功能B');
  assert.equal(await page.evaluate(() => window.replans.length), 0);
});
