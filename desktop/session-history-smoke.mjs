import assert from 'node:assert/strict';
import { _electron } from 'playwright-core';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const home=await mkdtemp(path.join(tmpdir(),'tf-session-smoke-'));
const folder=path.join(home,'港口项目');
const marker=path.join(folder,'keep.txt');
await mkdir(folder);
await writeFile(marker,'untouched');
const env={...process.env,TASKFLOW_DESKTOP_HOME:path.join(home,'profile'),TASKFLOW_NODE:process.execPath};
delete env.ELECTRON_RUN_AS_NODE;
let app,page;
const btn=name=>page.getByRole('button',{name,exact:true});
async function capture(name) {
  if(process.env.TF_SCREENSHOTS) await page.screenshot({path:path.join(process.env.TF_SCREENSHOTS,name+'.png')});
}
async function start() {
  const exe=process.argv[2];
  app=await _electron.launch({executablePath:exe,args:exe ? [] : ['desktop/main.mjs'],env,timeout:45000});
  page=await app.firstWindow({timeout:30000});
  page.setDefaultTimeout(15000);
  await btn('会话回收站').waitFor();
  await app.evaluate(({dialog},dir)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[dir]});},folder);
}
async function stop() {
  if(!app)return;
  await app.evaluate(({app:main})=>main.quit()).catch(()=>{});
  await app.close().catch(()=>{});
  app=null;
}
try {
  await start();
  const id=await page.evaluate(async()=>{
    const res=await fetch('/api/projects',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({name:'港口吊装模拟',filename:'会话.md',content:'仅用于目录与会话回归测试。'})});
    return (await res.json()).project.id;
  });
  await page.reload();
  const row=()=>page.locator('.sessionRow').filter({hasText:'港口吊装模拟'});
  await row().waitFor();
  await page.getByTitle('关联本地目录',{exact:true}).click();
  await row().getByText('港口项目').waitFor();
  await row().hover();
  await capture('sessions');
  await btn('删除会话 港口吊装模拟').click();
  await capture('delete');
  await page.keyboard.press('Escape');
  await row().hover();
  await btn('删除会话 港口吊装模拟').click();
  await btn('移到回收站').click();
  await row().waitFor({state:'hidden'});
  await page.keyboard.press('Control+k');
  await page.getByRole('combobox',{name:'筛选项目'}).fill('港口吊装模拟');
  assert.equal(await page.getByRole('option',{name:'港口吊装模拟'}).count(),0);
  await page.keyboard.press('Escape');
  await page.getByText('新会话',{exact:true}).first().waitFor();
  await stop();
  await start();
  await btn('最近目录').click();
  await page.getByText(folder,{exact:true}).waitFor();
  await capture('recent');
  await page.locator('.historyEntry').click();
  await page.locator('.harnessUnder').getByText('港口项目').waitFor();
  assert.equal(await row().count(),0);
  await btn('会话回收站').click();
  await capture('trash');
  await btn('恢复').click();
  await page.getByText('回收站为空').waitFor();
  await page.keyboard.press('Escape');
  await row().getByText('港口项目').waitFor();
  await btn('最近目录').click();
  await btn('移除记录 '+folder).click();
  await page.getByText('还没有使用过的目录。').waitFor();
  await page.keyboard.press('Escape');
  await row().locator('.session').click();
  await page.locator('.barTitle').filter({hasText:'港口吊装模拟'}).waitFor();
  await page.locator('.harnessUnder').getByText('港口项目').waitFor();
  await page.reload();
  await row().getByText('港口项目').waitFor();
  await btn('最近目录').click();
  await page.getByText('还没有使用过的目录。').waitFor();
  const prefs=JSON.parse(await readFile(path.join(env.TASKFLOW_DESKTOP_HOME,'desktop.json'),'utf8'));
  assert.equal(prefs.folders[id],folder);
  assert.deepEqual(prefs.recentFolders,[]);
  assert.equal(await readFile(marker,'utf8'),'untouched');
  console.log('PASS: trash, restart, recent folder reuse, restore and forget with project intact');
} catch(error) {
  await capture('failure').catch(()=>{});
  throw error;
} finally {
  await stop();
  await rm(home,{recursive:true,force:true,maxRetries:5,retryDelay:300});
}
