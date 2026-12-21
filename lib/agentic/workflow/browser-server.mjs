import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {minimalEnv} from '../../runtime/managed-process.mjs';
import {startNativeHttpRuntime} from '../../runtime/native-http-runtime.mjs';
import {runUniversalInteractiveE2e} from '../acceptance/playwright-universal.mjs';

export function serverEntry(files) {
  const pattern=/export\s+(?:(?:async\s+)?function|const|let)\s+(createServer|createApp)\b/u;
  for(const file of ['src/app.mjs','app.mjs','src/server.mjs','server.mjs']){
    const match=pattern.exec(String(files.get(file)));
    if(match) return {file,factory:match[1]};
  }
  try {
    const startCommand=JSON.parse(String(files.get('package.json'))).scripts?.start;
    return typeof startCommand==='string' && startCommand.trim() ? {startCommand} : null;
  } catch { return null; }
}

function harness({file,factory}){
  return `import {${factory} as factory} from '../${file}';
const app=await factory({dbPath:process.env.DB_PATH,dataDir:process.env.DATA_DIR});
const server=app?.server || app;
async function stop(){
  server.closeAllConnections?.();
  await app?.close?.();
  process.exit(0);
}
process.once('SIGTERM',stop);
process.once('SIGINT',stop);
process.stdin.once('end',stop);
process.stdin.resume();
server.listen(0,'127.0.0.1',()=>console.log('TASKFLOW_READY '+JSON.stringify({url:'http://127.0.0.1:'+server.address().port})));
`;
}

function waitReady(child){
  return new Promise((resolve,reject)=>{
    let output='',errors='';
    const timer=setTimeout(()=>reject(Error('浏览器服务器启动超时。')),15000);
    child.stderr.on('data',chunk=>{ errors=(errors+chunk).slice(-1500); });
    child.once('error',reject);
    child.once('close',()=>{
      clearTimeout(timer);
      reject(Error('浏览器服务器提前退出。'+errors));
    });
    child.stdout.on('data',chunk=>{
      output=(output+chunk).slice(-8192);
      const match=/^TASKFLOW_READY \{"url":"(http:\/\/127\.0\.0\.1:\d{1,5})"\}\r?\n/mu.exec(output);
      if(match){
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
  });
}

async function startFactory(cwd,extraEnv){
  const child=spawn(process.execPath,['.platform/serve.mjs'],{
    cwd,env:{...minimalEnv(),...extraEnv,NODE_ENV:'test'},windowsHide:true,
  });
  const closed=new Promise(resolve=>child.once('close',resolve));
  child.stdin.on('error',()=>{});
  async function stop(){
    child.stdin.end();
    const timer=setTimeout(()=>child.kill('SIGKILL'),2000);
    await closed;
    clearTimeout(timer);
  }
  try { return {url:await waitReady(child),stop}; }
  catch(error){ await stop(); throw error; }
}

async function materialize(files,cwd,entry){
  for(const [name,data] of files){
    const dest=path.join(cwd,name);
    await mkdir(path.dirname(dest),{recursive:true});
    await writeFile(dest,data,{flag:'wx'});
  }
  if(entry.factory){
    await mkdir(path.join(cwd,'.platform'));
    await writeFile(path.join(cwd,'.platform','serve.mjs'),harness(entry));
  }
}

export async function runDynamicBrowser(files,entry,scenario,signal){
  const cwd=await mkdtemp(path.join(tmpdir(),'tf-browser-srv-'));
  const extraEnv={DB_PATH:path.join(cwd,'.taskflow-e2e.sqlite'),DATA_DIR:path.join(cwd,'.taskflow-e2e-data')};
  let active;
  async function start(){
    signal.throwIfAborted();
    const runtime=entry.factory ? await startFactory(cwd,extraEnv) :
      await startNativeHttpRuntime({workspace:cwd,startCommand:entry.startCommand,extraEnv,signal,timeoutMs:15000});
    active=runtime;
    async function stop(){
      if(active!==runtime) return;
      const result=await runtime.stop();
      if(result?.terminationConfirmed===false) throw Error('未确认浏览器服务器退出。');
      active=null;
    }
    return {url:runtime.url,allowedOrigins:[new URL(runtime.url).origin],stop,
      async restart(){ await stop(); return start(); }};
  }
  try {
    await materialize(files,cwd,entry);
    await mkdir(extraEnv.DATA_DIR);
    return await runUniversalInteractiveE2e({adapter:{start},scenarios:[scenario],timeoutMs:15000});
  } finally {
    try { await active?.stop(); }
    finally { await rm(cwd,{recursive:true,force:true,maxRetries:4}); }
  }
}
