import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {supportsBrowserSupplement,parseScenario,runBrowserSupplement,browserProofMatches} from '../lib/agentic/workflow/browser-supplement.mjs';
import {buildBrownfieldReviewExecution} from '../lib/agentic/workflow/brownfield-nodes.mjs';

const select={type:'select',selector:'select',value:'blue'};
const end={type:'assertText',text:'saved blue restored'};
const actions=[{type:'fill',selector:'input',value:'saved'},select,{type:'click',selector:'button'},
  {type:'waitForSelector',selector:'#done'},{type:'restart'},{type:'reload'},end];

test('browser scenario validates actions and bounds',()=>{
  assert.equal(supportsBrowserSupplement(['tests/index.html','node_modules/x/index.html']),false);
  assert.equal(supportsBrowserSupplement(['client/index.html']),true);
  assert.deepEqual(parseScenario({actions}).actions,actions);
  for(const invalid of [[select],[end],[{type:'navigate'},select,end],[{...select,value:''},end],
    [{...select,selector:'x'.repeat(301)},end],[...Array(24).fill(select),end]])
    assert.throws(()=>parseScenario({actions:invalid}));
});

const server=`
import http from 'node:http';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
export function createApp({dbPath}){
 const db=new DatabaseSync(dbPath);
 db.exec('CREATE TABLE IF NOT EXISTS items(value TEXT,pid INTEGER)');
 const server=http.createServer((req,res)=>{
   if(req.url==='/save'){
     let body='';
     req.on('data',b=>body+=b);
     req.on('end',()=>{db.prepare('INSERT INTO items VALUES (?,?)').run(body,process.pid);res.end('ok')});
   }else if(req.url==='/'){
     const row=db.prepare('SELECT * FROM items').get();
     res.setHeader('Content-Type','text/html');
     res.end(readFileSync('public/index.html','utf8')+(row && row.pid!==process.pid?row.value+' restored':''));
   }else{
     res.setHeader('Content-Type','text/javascript');
     res.end(readFileSync('public/app.js'));
   }
 });
 return {server,close(){db.close()}};
}`;

test('pinned SQLite browser restart requires a different process',async t=>{
  const cwd=await mkdtemp(path.join(tmpdir(),'tf-browser-test-'));
  t.after(()=>rm(cwd,{recursive:true,force:true,maxRetries:4}));
  const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  git('init','-q');
  await mkdir(path.join(cwd,'public'));
  await writeFile(path.join(cwd,'app.mjs'),server);
  await writeFile(path.join(cwd,'public/index.html'),'<input id="item"><select id="color"><option>red</option><option>blue</option></select><button id="save">Save</button><script src="/app.js"></script>');
  await writeFile(path.join(cwd,'public/app.js'),`save.onclick=async()=>{
    await fetch('/save',{method:'POST',body:item.value+' '+color.value});
    save.id='done';
  };`);
  git('add','.');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','fixture');
  const state={brownfield:{headCommitSha:git('rev-parse','HEAD'),worktreePath:cwd},browserRequest:{}};
  await runBrowserSupplement({state,ac:new AbortController(),tracer:{registerArtifact(){}},
    resolveLlm:()=>({chat:async({messages})=>{
      const input=JSON.parse(messages[1].content);
      assert.equal(input.dynamicServer,true);
      assert.match(input.script,/save.onclick/);
      return {content:JSON.stringify({actions})};
    }})});
  assert.ok(browserProofMatches(state));
  assert.equal(state.browserProof.restartVerified,true);
  assert.equal(git('status','--porcelain','--untracked-files=all'),'');
  assert.equal(buildBrownfieldReviewExecution({ok:true},state).browserSuite.skipped,false);
});

test('review counts only current Node supplement',()=>{
  const brownfield={headCommitSha:'b',baseCommitSha:'a',supplementTest:{ok:true,stack:'node',head:'b',base:'a',candidateOutput:'passed'}};
  const review=()=>buildBrownfieldReviewExecution({ok:true},{brownfield});
  assert.equal(review().http.skipped,false);
  assert.equal(review().http.log,'passed');
  brownfield.headCommitSha='c';
  assert.equal(review().http.skipped,true);
});
