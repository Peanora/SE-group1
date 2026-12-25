import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { buildReviewScope } from '../lib/agentic/review/scope.mjs';
import { lintGeneratedCode } from '../lib/agentic/review/eslint.mjs';
import { readReviewKnowledge, recordReviewKnowledge } from '../lib/agentic/review/knowledge.mjs';
import { validateCodingChecklist } from '../lib/agentic/review/self-check.mjs';
import { computeProcessReviewMetrics } from '../lib/agentic/review/metrics.mjs';
import { reviewCandidateAndTests } from '../lib/agentic/acceptance/review.mjs';
import { buildReviewMessages } from '../lib/agentic/prompts/review.mjs';

test('B-4 later review contains exact diff, complete changed functions, original line numbers and no unrelated full source', () => {
  const old = [{path:'src/app.mjs',content:'export function changed() {\n  return 1;\n}\n'},
    {path:'public/unchanged.js',content:'export const stable = 1;\n'.repeat(500)}];
  const now = structuredClone(old); now[0].content = now[0].content.replace('return 1', 'return 2');
  const scope = buildReviewScope({candidateFiles:now,previousFiles:old,baseCommit:'a'.repeat(40),candidateCommit:'b'.repeat(40)});
  assert.equal(scope.mode,'incremental');assert.equal(scope.changes.length,1);
  assert.match(scope.changes[0].patch,/-  return 1;\n\+  return 2;/u);
  assert.match(scope.files[0].content,/1: export function changed\(\) \{[\s\S]*3: \}/u);
  const executionResult = {http:{},browserSuite:{}};
  const messages = buildReviewMessages({requirements:'x',candidateFiles:now,httpTestCode:'HUGE-UNCHANGED-HTTP',browserTestCode:'HUGE-UNCHANGED-BROWSER',
    executionResult,previousIssues:[{key:'retained'}],reviewScope:scope});
  assert.ok(messages[1].content.length < JSON.stringify(now).length/2);
  assert.doesNotMatch(messages[1].content,/HUGE-UNCHANGED|public\/unchanged/u);
  assert.match(messages[1].content,/retained/u);
  assert.equal(buildReviewScope({candidateFiles:now}).mode,'full');
  assert.equal(buildReviewScope({candidateFiles:[],previousFiles:old}).changes.filter(item=>item.deleted).length,2);
});

test('B-5 actual ESLint detects a 300-line function, empty catch, naming and unused variables without executing source', async () => {
  const code = 'export function Large_function() {\n  let unused_variable;\n'+Array.from({length:300},()=> '  Math.random();').join('\n')+'\n  try { throw Error(); } catch {}\n}';
  const result = await lintGeneratedCode([{path:'src/app.mjs',content:code}]);
  assert.equal(result.status,'completed',JSON.stringify(result));
  for(const rule of ['max-lines-per-function','camelcase','no-unused-vars','no-empty']) assert.ok(result.findings.some(finding=>finding.ruleId===rule && finding.severity==='major'),rule);
  const unavailable = await lintGeneratedCode([], {load:async()=>{throw Object.assign(new Error('missing'),{code:'ERR_MODULE_NOT_FOUND'});}});
  assert.equal(unavailable.status,'unavailable');
});

test('B-5 maintainability seat receives real lint and a long function yields a grounded major finding even with a lenient model', async () => {
  const code = 'export function app() {\n'+Array.from({length:300},()=> '  Math.random();').join('\n')+'\n}';
  const seen=[];const llm={chat:async input=>{seen.push(JSON.parse(input.messages[1].content));return{content:JSON.stringify({verdict:'pass',checklist:[{item:'检查',status:'pass',note:'已读取给定源码'}],issues:[]}),receipt:{durationMs:1}};}};
  const result=await reviewCandidateAndTests({llm,parallelSeats:true,requirements:'x',candidateFiles:[{path:'src/app.mjs',content:code}],httpTestCode:'',browserTestCode:'',
    executionResult:{allPassed:true,http:{},browserSuite:{}},candidateCommit:'a'.repeat(40),sourceHash:'b'.repeat(64)});
  assert.equal(result.seats.length,4);
  assert.equal(seen.find(input=>input.reviewSeat.id==='code_maintainability').generatedCodeLint.status,'completed');
  assert.ok(result.issues.some(issue=>issue.level==='major' && issue.title==='max-lines-per-function' && issue.evidenceStatus==='verified'));
});

test('B-6 closed bug root cause learns once across retries, later reviews, restart and concurrent independent updates', async t => {
  const directory=await mkdtemp(path.join(os.tmpdir(),'review-knowledge-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const bug={key:'missing-input',bugId:'BUG-1',rootCause:'缺少输入校验',originCommit:'a'.repeat(40),status:'closed',
    closureEvidence:{candidateCommit:'b'.repeat(40),sourceHash:'c'.repeat(64)}};
  const args={reviewId:'run-1/review-2',review:{runId:'run-1',complete:true,defectDensity:5},closedBugs:[bug]};
  await Promise.all([recordReviewKnowledge(directory,args),recordReviewKnowledge(directory,args)]);
  await recordReviewKnowledge(directory,{...args,reviewId:'run-1/review-3'});
  const data=await readReviewKnowledge(directory);
  assert.equal(data.items.find(item=>item.id==='REV-INPUT').hits,1);
  assert.equal(data.reviews.length,2);assert.equal(data.closed.length,1);
  assert.equal(JSON.parse(await readFile(path.join(directory,'checklists.json'),'utf8')).version,1);
  await assert.rejects(recordReviewKnowledge(directory,{...args,review:{...args.review,defectDensity:6}}),/different evidence/u);
  await recordReviewKnowledge(directory,{...args,reviewId:'run-2/review-1',review:{...args.review,runId:'run-2'},closedBugs:[{...bug,rootCause:'new real root cause'}]});
  assert.ok((await readReviewKnowledge(directory)).items.some(item=>item.candidate));
});

test('B-6 archived coding checklists still require complete evidence to be called verified', async () => {
  const knowledge=await readReviewKnowledge();const files=[{path:'src/app.mjs',content:'export const ok = true;'}];
  const checks=knowledge.items.map(item=>({id:item.id,status:'pass',note:'检查该位置',evidence:{path:'src/app.mjs',startLine:1,endLine:1,quote:files[0].content}}));
  assert.equal(validateCodingChecklist({checklistVersion:knowledge.version,checks},knowledge,files).ok,true);
  for(const changed of [checks.slice(1),checks.map(item=>({...item,status:'fail'})),checks.map(item=>({...item,evidence:{...item.evidence,quote:'fake'}}))]) {
    assert.equal(validateCodingChecklist({checklistVersion:knowledge.version,checks:changed},knowledge,files).ok,false);
  }
});

test('B-7 effort units, data-based defect classes and cross-run density do not invent missing values', () => {
  const input={issues:[{evidenceStatus:'verified',reworkRounds:3},{evidenceStatus:'verified',changedLines:2},{evidenceStatus:'verified'},
    {evidenceStatus:'unverified',changedLines:100}],seats:[{durationMs:20},{durationMs:30}],preparationMs:10,reworkMs:40,sloc:1000,
    history:[{complete:true,defectDensity:10},{complete:false,defectDensity:99}]};
  const metrics=computeProcessReviewMetrics(input);
  assert.equal(metrics.Ereview,100);assert.equal(metrics.errMajor,1);assert.equal(metrics.errMinor,1);assert.equal(metrics.unclassified,1);
  assert.equal(metrics.historicalBaseline,10);assert.match(metrics.warning,/可能不够彻底/u);
  const unknown=computeProcessReviewMetrics({issues:input.issues});assert.equal(unknown.Ereview,null);assert.equal(unknown.defectDensity,null);assert.equal(unknown.historicalBaseline,null);
});

test('incomplete review retains malformed-response receipt and never routes an untriaged test failure to coding', async () => {
  const receipt={durationMs:3,model:'fixture',inputTokens:10,outputTokens:2};
  const result=await reviewCandidateAndTests({llm:{chat:async()=>({content:'not JSON',receipt})},requirements:'x',
    candidateFiles:[{path:'src/app.mjs',content:'export const value = 1;'}],httpTestCode:'',browserTestCode:'',parallelSeats:false,
    executionResult:{allPassed:false,http:{ok:false,failures:[]},browserSuite:{ok:false,failures:[]}}});
  assert.equal(result.verdict,'incomplete');assert.notEqual(result.routing,'rework_code');assert.notEqual(result.routing,'accepted');
  assert.deepEqual(result.receipts,[receipt]);
});

test('B-4 complete tracer baseline is reused in a later round; missing baseline is explicitly full scope', async () => {
  const seen=[];const tracer={log(){},recordPrompt(){}};
  const llm={chat:async input=>{seen.push(JSON.parse(input.messages[1].content));return{content:JSON.stringify({verdict:'pass',checklist:[{item:'源码',status:'pass',note:'完整检查'}],issues:[]})};}};
  const input={llm,tracer,requirements:'x',httpTestCode:'',browserTestCode:'',parallelSeats:false,
    candidateFiles:[{path:'src/app.mjs',content:'export function answer() { return 1; }'}],
    executionResult:{allPassed:true,http:{},browserSuite:{}},candidateCommit:'a'.repeat(40),sourceHash:'b'.repeat(64)};
  await reviewCandidateAndTests(input);
  await reviewCandidateAndTests({...input,round:2,candidateCommit:'c'.repeat(40),candidateFiles:[{path:'src/app.mjs',content:'export function answer() { return 2; }'}]});
  assert.equal(seen[0].reviewScope.mode,'full');assert.equal(seen[1].reviewScope.mode,'incremental');
  assert.equal(seen[1].reviewScope.baseCommit,'a'.repeat(40));assert.match(seen[1].reviewScope.changes[0].patch,/return 2/u);
});

test('same-commit review retry falls back to full scope instead of producing an empty incremental diff', async () => {
  const seen=[];const tracer={log(){},recordPrompt(){}};
  const llm={chat:async input=>{seen.push(JSON.parse(input.messages[1].content));return{content:JSON.stringify({verdict:'pass',checklist:[{item:'源码',status:'pass',note:'完整检查'}],issues:[]})};}};
  const input={llm,tracer,requirements:'x',httpTestCode:'',browserTestCode:'',parallelSeats:false,
    candidateFiles:[{path:'src/app.mjs',content:'export function answer() { return 1; }'}],
    executionResult:{allPassed:true,http:{},browserSuite:{}},candidateCommit:'a'.repeat(40),sourceHash:'b'.repeat(64)};
  await reviewCandidateAndTests(input);
  await reviewCandidateAndTests({...input,round:2,attempt:2});
  assert.equal(seen[1].reviewScope.mode,'full');
  assert.ok(seen[1].candidateFiles.some(f=>f.path==='src/app.mjs'));
});
