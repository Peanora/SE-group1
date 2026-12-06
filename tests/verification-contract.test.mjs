import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { assertCompiledManifest, assertNoAssertionRelaxation, canonicalJSON, createVerificationControl, compileManifest, compileTaskManifest, inspectVerificationProposal, restoreFrozenWorkerManifest, readJsonPath, resolveScenarioPath, resolveScenarioValue, HTTP_LIMITS } from '../lib/verification-contract.mjs';
import { runHttpScenarios } from '../lib/http-scenarios.mjs';
import { inspectStagedHttp } from '../lib/staged-http-verification.mjs';
import { browserExpectedRejections, verificationBehaviorResults } from '../lib/verification-behavior-witnesses.mjs';

const baseBinding = { projectId: 'project', runId: '1234-run', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) };
const execution = { ...baseBinding, taskId: 'task', attemptId: 'attempt', candidateCommit: 'c'.repeat(40) };
const files = [{ path: 'src/app.mjs', content: 'export async function createApp(){return {handle(){return {status:500,headers:{"content-type":"application/json"},body:"{}"}}}}' }, { path: 'tests/forged.test.mjs', content: 'throw new Error("Never run candidate tests");' }, { path: 'docs/passed.json', content: '{"passed":true}' }];
const status = (id, value = 200) => ({ id, op: 'status', value });
function proposal() {
  return { version: 1, id: 'generic-demo', name: 'Controlled HTTP observations', sessions: ['alice', 'bob'], steps: [
    { id: 'alice_login', type: 'request', dependsOn: [], requirementIds: ['REQ1'], request: { id: 'login_a', method: 'POST', path: '/login', session: 'alice', body: { user: 'alice' }, assertions: [status('login_a_status')] } },
    { id: 'bob_login', type: 'request', dependsOn: [], requirementIds: ['REQ1'], request: { id: 'login_b', method: 'POST', path: '/login', session: 'bob', body: { user: 'bob' }, assertions: [status('login_b_status')] } },
    { id: 'create', type: 'request', dependsOn: ['alice_login'], requirementIds: ['REQ1'], request: { id: 'create_item', method: 'POST', path: '/items', session: 'alice', body: { title: 'contract data' }, assertions: [status('create_status', 201), { id: 'create_id', op: 'jsonExists', path: '$.id' }], captures: [{ name: 'itemId', path: '$.id' }] } },
    { id: 'race', type: 'concurrent', dependsOn: ['create', 'bob_login'], requirementIds: ['REQ2'], requests: ['alice', 'bob'].map((session, index) => ({ id: `race_${index}`, method: 'POST', path: '/claim', session, body: { itemId: { $var: 'itemId' } }, assertions: [{ id: `race_status_${index}`, op: 'statusIn', value: [201, 409] }] })), expectedStatuses: [201, 409] },
    { id: 'restart', type: 'restart', dependsOn: ['race'], requirementIds: ['REQ2'] },
    { id: 'persisted', type: 'request', dependsOn: ['restart'], requirementIds: ['REQ2'], request: { id: 'read_item', method: 'GET', path: '/items/${itemId}', session: 'alice', assertions: [status('read_status'), { id: 'read_id', op: 'jsonEquals', path: '$.id', value: { $var: 'itemId' } }, { id: 'read_names', op: 'jsonLength', path: '$.names', value: 1 }, { id: 'read_count', op: 'jsonEquals', path: '$.count', value: 1 }, { id: 'read_text', op: 'textIncludes', value: 'names' }] } },
  ] };
}
function numberProposal({ nested = false, captureOnly = false, expected = null } = {}) {
  return { version: 1, id: 'json-number', name: 'JSON number safety', sessions: [], steps: [
    { id: 'number', type: 'request', dependsOn: [], requirementIds: ['REQ1', 'REQ2'], request: {
      id: 'read_number', method: 'GET', path: '/number', assertions: [status('number_status'),
        ...(captureOnly ? [] : [{ id: 'number_equals', op: 'jsonEquals', path: nested ? '$.items[0].amount' : '$', value: expected }]),
        ...(nested ? [{ id: 'number_exists', op: 'jsonExists', path: '$.safe' }] : [])],
      captures: [{ name: 'amount', path: nested ? '$.items[0].amount' : '$' }],
    } },
  ] };
}
function approved(raw = proposal(), binding = baseBinding) {
  const control = createVerificationControl(), input = { proposal: raw, requirements: ['REQ1', 'REQ2'], binding };
  const approval = control.approve(input), manifest = compileManifest({ ...input, approval }); control.beginCoding(approval); return { control, input, approval, manifest };
}

test('behavior coverage must compile before freeze and resolves actual assertion rows for the package', () => {
  const raw = proposal();
  raw.browser = { version: 1, sessions: ['operator'], groups: [{ id: 'verification', sessions: ['operator'] }], steps: [
    { id: 'open', session: 'operator', op: 'goto', path: '/', requirementIds: ['REQ2'] },
    { id: 'read', session: 'operator', op: 'text', testId: 'stored-record', value: 'contract data', requirementIds: ['REQ2'] },
  ] };
  raw.behaviorCoverage = { requirements: [
    { id: 'REQ1', behaviors: [{ id: 'REQ1-B1', kind: 'http', description: 'A successful write returns the new record ID.' }] },
    { id: 'REQ2', behaviors: [{ id: 'REQ2-B1', kind: 'browser', description: 'The stored record is displayed on opening the page.' }] },
  ], mappings: [
    { behaviorId: 'REQ1-B1', scenarioId: 'http', operationStepIds: ['step:create'], assertionStepIds: ['check:create_id'] },
    { behaviorId: 'REQ2-B1', scenarioId: 'verification', operationStepIds: ['open'], assertionStepIds: ['read'] },
  ] };
  const bad = structuredClone(raw);
  bad.behaviorCoverage.mappings[1].assertionStepIds = ['open'];
  assert.throws(() => approved(bad), error => error.code === 'behavior_coverage_missing' && error.coverage.missing.includes('REQ2-B1'));
  const { manifest } = approved(raw);
  const http = { checks: [{ id: 'create_id', passed: true }] };
  const browser = { checks: [{ id: 'BROWSER-DESKTOP-read', passed: true }, { id: 'BROWSER-MOBILE-read', passed: true }] };
  assert.deepEqual(verificationBehaviorResults(manifest, http, browser).map(item => item.assertionCheckIds),
    [['create_id'], ['BROWSER-DESKTOP-read', 'BROWSER-MOBILE-read']]);
  browser.checks.pop();
  assert.throws(() => verificationBehaviorResults(manifest, http, browser), /REQ2-B1/u);
});

test('an expected browser rejection needs the same behavior, an approved status and a real submit action', () => {
  const raw = proposal();
  raw.steps[2].request.assertions[0].value = 409;
  raw.browser = { version: 1, sessions: ['operator'], steps: [
    { id: 'home', session: 'operator', op: 'goto', path: '/', requirementIds: ['REQ1', 'REQ2'] },
    { id: 'submit', session: 'operator', op: 'click', testId: 'submit', requirementIds: ['REQ1'] },
    { id: 'feedback', session: 'operator', op: 'text', testId: 'feedback', value: 'That name is taken', requirementIds: ['REQ1'] },
    { id: 'read', session: 'operator', op: 'text', testId: 'stored-record', value: 'contract data', requirementIds: ['REQ2'] },
  ] };
  raw.behaviorCoverage = { requirements: [
    { id: 'REQ1', behaviors: [
      { id: 'REQ1-B1', kind: 'either', description: 'Reject a duplicate and display the reason' },
      { id: 'REQ1-B2', kind: 'browser', description: 'Repeat the same rejection after reopening' },
    ] },
    { id: 'REQ2', behaviors: [{ id: 'REQ2-B1', kind: 'browser', description: 'The stored record is displayed' }] },
  ], mappings: [
    { behaviorId: 'REQ1-B1', scenarioId: 'http', operationStepIds: ['step:create'], assertionStepIds: ['check:create_status'] },
    { behaviorId: 'REQ1-B1', scenarioId: 'browser', operationStepIds: ['fill', 'submit'], assertionStepIds: ['feedback', 'count'] },
    { behaviorId: 'REQ1-B2', scenarioId: 'browser', operationStepIds: ['reenter', 'resubmit'], assertionStepIds: ['feedback-after', 'count-after'] },
    { behaviorId: 'REQ2-B1', scenarioId: 'browser', operationStepIds: ['home'], assertionStepIds: ['read'] },
  ] };
  const action = (id, testId, op, value) => ({ id, session: 'operator', requirementIds: ['REQ1'], testId, op, value });
  raw.browser.steps.splice(1, 0, action('fill', 'item-name', 'fill', 'contract data'));
  raw.browser.steps.push(action('count', 'stored-record', 'count', 1),
    { id: 'reopen', session: 'operator', op: 'relaunchBrowser', path: '/', requirementIds: ['REQ1'] },
    action('reenter', 'item-name', 'fill', 'contract data'),
    { id: 'resubmit', session: 'operator', op: 'click', testId: 'submit', requirementIds: ['REQ1'] },
    action('feedback-after', 'feedback', 'text', 'That name is taken'), action('count-after', 'stored-record', 'count', 1));
  const request = [{ method: 'POST', path: '/items', status: 409 }];
  assert.deepEqual([...browserExpectedRejections(approved(raw).manifest)], [['submit', request], ['resubmit', request]]);
  raw.browser.steps.find(step => step.id === 'reenter').value = 'a different name';
  assert.deepEqual([...browserExpectedRejections(approved(raw).manifest)], [['submit', request]]);
  raw.steps[2].request.assertions[0].value = 500;
  assert.equal(browserExpectedRejections(approved(raw).manifest).size, 0);
});

test('sealed Worker manifests restore only with an exact supported policy and identical assertions', () => {
  const { manifest, input } = approved();
  const { checks, manifestHash: _hash, ...body } = manifest;
  const policyHash = 'c1eec9c22e5c5aff2e38a5fbc398b0ec80f33c89957dd56725440bc5872888e1';
  const manifestHash = createHash('sha256').update(canonicalJSON({ ...body, policyHash })).digest('hex');
  const archived = restoreFrozenWorkerManifest(input, { policyHash, manifestHash });
  assert.deepEqual(archived, { ...body, policyHash, manifestHash, checks });
  assert.equal(assertCompiledManifest(archived, input.binding), archived);
  const changed = structuredClone(input);
  changed.proposal.steps[0].request.assertions[0].value = 201;
  assert.throws(() => restoreFrozenWorkerManifest(changed, { policyHash, manifestHash }), /全部检查不一致/u);
  assert.throws(() => restoreFrozenWorkerManifest(input, { policyHash: 'e'.repeat(64), manifestHash }), /规则不受支持/u);
});
async function directory(t) {
  const value = await mkdtemp(path.join(os.tmpdir(), 'verification-contract-'));
  t.after(async () => { const relative = path.relative(path.resolve(os.tmpdir()), value); assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await rm(value, { recursive: true, force: true }); }); return value;
}
function complete(report, manifest) {
  assert.equal(report.manifestHash, manifest.manifestHash);
  assert.equal(report.checks.length, manifest.checks.length);
  assert.deepEqual(report.checks.map(check => check.id), manifest.checks.map(check => check.id));
  assert.ok(report.checks.every(check => typeof check.passed === 'boolean' && typeof check.actual === 'string'));
  assert.equal(report.coverage, 'structural_only');
}
async function mocked(t, mode, raw = proposal()) {
  const rootDir = await directory(t);
  const script = `
    import {mock} from 'node:test';import {writeFile} from 'node:fs/promises';
    const raw=${JSON.stringify(raw)},files=${JSON.stringify(files)},binding=${JSON.stringify(execution)},rootDir=${JSON.stringify(rootDir)},mode=${JSON.stringify(mode)};
    let starts=0,stops=0,revocations=0,requests=[],workspaces=[],attempts=0,claimed=0,control,approval;
    const controller=new AbortController();
    const projectFiles=await import(${JSON.stringify(new URL('../lib/project-files.mjs', import.meta.url).href)});
    mock.module(${JSON.stringify(new URL('../lib/project-files.mjs', import.meta.url).href)},{namedExports:{...projectFiles,readProjectFiles:async workspace=>{
      const actual=await projectFiles.readProjectFiles(workspace);
      if(mode==='final-read-revoke'&&stops===2){control.revoke(approval);revocations++;}
      return actual;
    }}});
    function response(status,json,headers={}){return {status,headers:{'content-type':'application/json',...headers},body:Buffer.from(JSON.stringify(json))};}
    mock.module(${JSON.stringify(new URL('../lib/web-runtime.mjs', import.meta.url).href)},{namedExports:{startWebRuntime:async options=>{
      const number=++starts;workspaces.push(options.workspace);options.onEvent?.({type:'ready'});
      return {pid:100+number,request:async request=>{
        requests.push(request);
        if(mode==='cancel'&&requests.length===1)queueMicrotask(()=>controller.abort());
        if(mode==='timeout'||mode==='cancel')return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true}));
        if(mode==='tamper')await writeFile(options.workspace+'/src/app.mjs','external edit');
        if(mode==='all-fail')return response(500,{passed:true});
        if(mode==='large-response')return {status:200,headers:{'content-type':'text/plain'},body:Buffer.alloc(65537,97)};
        if(mode==='unsafe-cookie')return response(200,{},{'set-cookie':['external_cookie=bad; HttpOnly']});
        if(mode.startsWith('json-number:'))return {status:200,headers:{'content-type':'application/json'},body:Buffer.from(mode.slice('json-number:'.length))};
        if(request.path==='/login'){const user=JSON.parse(request.body).user;return response(200,{user},{'set-cookie':['app_session='+user+'; HttpOnly; Path=/; SameSite=Lax']});}
        if(request.path==='/items')return response(201,{id:mode==='bad-capture'?{}:mode==='large-capture'?'x'.repeat(5000):mode==='expansion'?'x'.repeat(4090):'A/B?x=1'});
        if(request.path==='/claim')return response(++claimed===1?201:409,{ok:true});
        return response(200,{id:'A/B?x=1',names:['one'],count:mode==='lost-persistence'?0:1});
      },stop:async()=>{stops++;return {pid:100+number,startedAt:'mock-'+number,status:mode==='unknown-stop'?'reconciliation_required':'stopped',terminationConfirmed:mode!=='unknown-stop',exitCode:0,stopAcknowledged:mode!=='bad-stop',sourceUnchanged:mode!=='tamper'};}};
    }}});
    const {createVerificationControl,compileManifest}=await import(${JSON.stringify(new URL('../lib/verification-contract.mjs', import.meta.url).href)});
    control=createVerificationControl();const input={proposal:raw,requirements:['REQ1','REQ2'],binding:${JSON.stringify(baseBinding)}};
    approval=control.approve(input);const manifest=compileManifest({...input,approval});control.beginCoding(approval);
    const {runHttpScenarios}=await import(${JSON.stringify(new URL('../lib/http-scenarios.mjs', import.meta.url).href)});
    // Leave snapshot I/O time; the first mocked request deliberately waits for the total deadline.
    const report=await runHttpScenarios({manifest,files,rootDir,binding,signal:controller.signal,executable:'unused-mock',timeoutMs:mode==='timeout'?1000:10000,onEvent:event=>{if(mode==='revoke'&&event.id==='login_a_status'||mode==='final-publish-revoke'&&event.id==='SYS_FINAL'&&event.passed){control.revoke(approval);revocations++;}},runtimeFactory:()=>{throw new Error('client factory must not execute');}});
    process.stdout.write(JSON.stringify({report,starts,stops,revocations,requests,workspaces,manifest}));
  `;
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-test-module-mocks', '--input-type=module'], { cwd: fileURLToPath(new URL('..', import.meta.url)), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = ''; const timer = setTimeout(() => { child.kill(); reject(new Error('trusted scenario mock timed out')); }, 15000);
    child.stdout.on('data', chunk => { out += chunk; }); child.stderr.on('data', chunk => { err += chunk; }); child.on('error', reject);
    child.on('close', code => { clearTimeout(timer); if (code !== 0) reject(new Error(err)); else { try { resolve(JSON.parse(out)); } catch { reject(new Error(err + out)); } } }); child.stdin.end(script);
  });
}

test('控制器批准→编译→锁定编码阶段；哈希稳定且不含候选通过标记', () => {
  const a = approved(); assert.match(a.manifest.manifestHash, /^[a-f0-9]{64}$/u); assert.ok(Object.isFrozen(a.manifest.steps[0].request));
  assert.equal(compileManifest({ ...a.input, approval: a.approval }).manifestHash, a.manifest.manifestHash);
  assert.throws(() => a.control.approve(a.input), /编码开始/u);
  assert.throws(() => compileManifest({ ...a.input, approval: JSON.parse(JSON.stringify(a.approval)) }), /可信/u);
  assert.throws(() => compileManifest({ ...a.input, binding: { ...baseBinding, planRevision: 'd'.repeat(64) }, approval: a.approval }), /变化/u);
});

function artifactProposal() {
  const value = proposal();
  value.steps = [value.steps[0],
    { id: 'README', type: 'artifact', dependsOn: [], requirementIds: ['REQ2'], artifact: { kind: 'readme', path: 'README.md' } },
    { id: 'suite', type: 'artifact', dependsOn: [], requirementIds: ['REQ2'], artifact: { kind: 'node-tests', paths: ['tests/core.test.mjs'] } },
  ];
  value.browser = { version: 1, sessions: ['alice'], steps: [
    { id: 'GOTO', session: 'alice', op: 'goto', path: '/', requirementIds: ['REQ1'] },
    { id: 'BOARD', session: 'alice', op: 'visible', testId: 'board', value: true, requirementIds: ['REQ1'] },
  ] };
  value.taskScopes = [
    { taskId: 'base', httpStepIds: ['alice_login'], browserStepIds: ['BOARD'] },
    { taskId: 'deliver', httpStepIds: ['alice_login', 'README', 'suite'], browserStepIds: ['BOARD'] },
  ];
  const tasks = [
    { id: 'base', requirementIds: ['REQ1'], dependsOn: [], writePaths: ['src/app.mjs'] },
    { id: 'deliver', requirementIds: ['REQ2'], dependsOn: ['base'], writePaths: ['README.md', 'tests/core.test.mjs'] },
  ];
  return { proposal: value, tasks, requirements: ['REQ1', 'REQ2'], binding: baseBinding };
}

test('独立项目证据进入已批准清单并与真实 HTTP 和浏览器检查一起派生', () => {
  const input = artifactProposal(), control = createVerificationControl(), approval = control.approve(input);
  const parent = compileManifest({ ...input, approval });
  control.beginCoding(approval);
  assert.deepEqual(parent.checks.filter(check => check.id.startsWith('ARTIFACT_')), [
    { id: 'ARTIFACT_README', name: '独立项目证据 readme', stepId: 'README' },
    { id: 'ARTIFACT_suite', name: '独立项目证据 node-tests', stepId: 'suite' },
  ]);
  const base = compileTaskManifest({ manifest: parent, taskId: 'base', tasks: input.tasks });
  assert.deepEqual(base.steps.map(item => item.type), ['request']);
  const final = compileTaskManifest({ manifest: parent, taskId: 'deliver', tasks: input.tasks });
  assert.deepEqual(final.steps.map(item => item.type), ['request', 'artifact', 'artifact']);
  assert.deepEqual(final.browser.steps.map(item => item.id), ['GOTO', 'BOARD']);
  assert.deepEqual(final.checks.map(item => item.id), parent.checks.map(item => item.id));
  const inherited = artifactProposal();
  inherited.tasks[0].writePaths.push(inherited.tasks[1].writePaths.shift());
  assert.doesNotThrow(() => inspectVerificationProposal(inherited));
});

test('逐任务拖拽覆盖必须选择拖拽后的真实状态断言', () => {
  const input = artifactProposal();
  input.proposal.browser.steps.push(
    { id: 'before-drag', session: 'alice', op: 'text', testId: 'done-column', value: '暂无任务', requirementIds: ['REQ1'] },
    { id: 'drag-task', session: 'alice', op: 'drag', testId: 'task-card', targetTestId: 'done-column', requirementIds: ['REQ1'] },
    { id: 'after-drag', session: 'alice', op: 'text', testId: 'done-column', value: '计划任务', requirementIds: ['REQ1'] },
  );
  input.proposal.taskScopes[0].browserStepIds = ['before-drag'];
  assert.throws(() => inspectVerificationProposal(input), /拖拽后状态/u);
  input.proposal.taskScopes[0].browserStepIds = ['after-drag'];
  const control = createVerificationControl(), approval = control.approve(input);
  const manifest = compileManifest({ ...input, approval });
  control.beginCoding(approval);
  const scoped = compileTaskManifest({ manifest, taskId: 'base', tasks: input.tasks });
  assert.deepEqual(scoped.browser.steps.slice(-3).map(item => item.id), ['before-drag', 'drag-task', 'after-drag']);
});

test('独立项目证据拒绝不完整分组、无真实运行断言、越界文件及模型接口阶段提交', () => {
  const variants = [
    input => { input.proposal.taskScopes[1].httpStepIds.pop(); },
    input => { input.proposal.taskScopes[0].httpStepIds.push('README'); },
    input => { input.proposal.taskScopes[1].httpStepIds.shift(); },
    input => { input.proposal.taskScopes[1].browserStepIds = ['GOTO']; },
    input => { input.proposal.steps[1].dependsOn = ['alice_login']; },
    input => { [input.proposal.steps[0], input.proposal.steps[1]] = [input.proposal.steps[1], input.proposal.steps[0]]; input.proposal.steps[1].dependsOn = ['README']; },
    input => { input.proposal.steps[2].artifact.path = 'tests/original.test.mjs'; },
    input => { input.proposal.steps[2].artifact.paths = ['tests/secret.test.mjs']; },
    input => { input.proposal.steps[2].artifact = { kind: 'readme', path: 'README.md' }; },
    input => { input.proposal.steps[0].request.assertions[0].id = 'ARTIFACT_README'; },
    input => { delete input.proposal.taskScopes; delete input.proposal.browser; },
  ];
  for (const change of variants) {
    const input = artifactProposal();
    change(input);
    assert.throws(() => inspectVerificationProposal(input), { code: 'invalid_contract' });
  }
  const input = artifactProposal();
  delete input.proposal.taskScopes;
  delete input.proposal.browser;
  assert.throws(() => inspectStagedHttp(input.proposal, input), { code: 'invalid_staged_http', field: 'steps[1].type' });
});

test('编前更换清单使旧审批失效，不接受candidate给的approved布尔', () => {
  const control = createVerificationControl(), input = { proposal: proposal(), requirements: ['REQ1', 'REQ2'], binding: baseBinding };
  const old = control.approve(input); const newer = structuredClone(input); newer.proposal.name = 'new contract'; control.approve(newer);
  assert.throws(() => compileManifest({ ...input, approval: old }), /当前可信/u);
  assert.throws(() => compileManifest({ ...input, approval: { ...old, approved: true, phase: 'before_coding' } }), /可信/u);
  const cap = control.approve(newer); assert.throws(() => compileManifest({ ...input, approval: cap }), /变化/u);
});

test('未知REQ、未覆盖REQ、环、未知依赖、前向依赖和空断言拒绝', () => {
  const mutations = [value => { value.steps.forEach(step => { step.requirementIds = ['REQ1']; }); }, value => { value.steps[0].requirementIds = ['UNKNOWN']; }, value => { value.steps[0].dependsOn = ['persisted']; }, value => { value.steps[0].dependsOn = ['unknown']; }, value => { value.steps[0].dependsOn = ['bob_login']; }, value => { value.steps[0].request.assertions = []; }, value => { value.steps[1].request.assertions[0].id = 'login_a_status'; }];
  for (const mutate of mutations) { const value = proposal(); mutate(value); assert.throws(() => approved(value), { code: 'invalid_contract' }); }
});

test('外部URL、编码绕过、任意头、JS/SQL/命令字段和非法JSONPath拒绝', () => {
  const badPaths = ['https://example.com/', '//example.com/a', '/\\example.com/a', '/%2f%2fexample.com', '/api/../secret', '/api#fragment'];
  for (const bad of badPaths) { const value = proposal(); value.steps[0].request.path = bad; assert.throws(() => approved(value)); }
  for (const key of ['headers', 'script', 'sql', 'command', 'passed']) { const value = proposal(); value.steps[0].request[key] = 'untrusted'; assert.throws(() => approved(value)); }
  for (const bad of ['$.constructor', '$.__proto__.value', '$.prototype', '$["field"]', '$.items[*]', '$.items[99999]']) assert.throws(() => readJsonPath({}, bad));
  let invoked = false; const object = {}; Object.defineProperty(object, 'x', { get() { invoked = true; return 1; } }); assert.throws(() => readJsonPath(object, '$.x')); assert.equal(invoked, false);
  assert.deepEqual(readJsonPath(JSON.parse('{"rows":[{"value":7}]}'), '$.rows[0].value'), { found: true, value: 7 });
});

test('只接收纯JSON，不运行getter或循环对象，不允许未依赖变量/并发捕获', () => {
  const value = proposal(); let invoked = false; Object.defineProperty(value, 'hidden', { enumerable: true, get() { invoked = true; throw new Error('must not run'); } }); assert.throws(() => approved(value)); assert.equal(invoked, false);
  const cycle = proposal(); cycle.loop = cycle; assert.throws(() => approved(cycle));
  const missing = proposal(); missing.steps[5].dependsOn = ['bob_login']; assert.throws(() => approved(missing));
  const concurrent = proposal(); concurrent.steps[3].requests[0].captures = [{ name: 'raceId', path: '$.id' }]; assert.throws(() => approved(concurrent));
  const sameSession = proposal(); sameSession.steps[3].requests[1].session = 'alice'; assert.throws(() => approved(sameSession));
  const arrayMethod = proposal(); let called = false; Object.defineProperty(arrayMethod.steps, 'map', { value() { called = true; return []; } }); assert.throws(() => approved(arrayMethod)); assert.equal(called, false);
  const customPrototype = proposal(); Object.setPrototypeOf(customPrototype.steps, { map() { called = true; } }); assert.throws(() => approved(customPrototype)); assert.equal(called, false);
});

test('捕获名和$var只允许字符串，不把布尔true与字符串true当成同一变量', () => {
  const named = proposal(); named.steps[2].request.captures[0].name = 'true';
  named.steps[3].requests.forEach(request => { request.body.itemId.$var = 'true'; });
  named.steps[5].request.path = '/items/${true}'; named.steps[5].request.assertions[1].value.$var = 'true';
  assert.doesNotThrow(() => approved(named));
  assert.equal(resolveScenarioValue({ $var: 'true' }, { true: 7 }), 7);
  for (const value of [true, false, ['true'], 1, null, {}]) {
    const badCapture = structuredClone(named); badCapture.steps[2].request.captures[0].name = value;
    assert.throws(() => approved(badCapture), /捕获变量/u);
    const badReference = structuredClone(named); badReference.steps[3].requests[0].body.itemId.$var = value;
    assert.throws(() => approved(badReference), /变量引用/u);
    assert.throws(() => resolveScenarioValue({ $var: value }, { true: 7, false: 8 }), /变量引用/u);
  }
  const aliases = { version: 1, id: 'alias', name: 'no coerced variables', sessions: [], steps: [true, 'true'].map((name, index) => ({
    id: `capture_${index}`, type: 'request', dependsOn: [], requirementIds: ['REQ1', 'REQ2'],
    request: { id: `read_${index}`, method: 'GET', path: '/number', assertions: [status(`status_${index}`)], captures: [{ name, path: '$' }] },
  })) };
  assert.throws(() => approved(aliases), /捕获变量/u);
});

test('规范JSON递归拒绝非有限number，保留正常JSON数值与null', () => {
  for (const value of [Infinity, -Infinity, NaN]) {
    assert.throws(() => canonicalJSON(value), /有限/u);
    assert.throws(() => canonicalJSON({ nested: [0, { amount: value }] }), /有限/u);
  }
  assert.equal(canonicalJSON({ z: null, a: [-1, 0, 1.5, 1e300] }), '{"a":[-1,0,1.5,1e+300],"z":null}');
});

test('步骤、正文、断言、变量及总预算都有硬上限', () => {
  const large = proposal(); large.steps[0].request.body = { value: 'x'.repeat(HTTP_LIMITS.bodyBytes) }; assert.throws(() => approved(large));
  const steps = proposal(); steps.steps = Array.from({ length: 41 }, (_, index) => ({ ...structuredClone(steps.steps[0]), id: 'step' + index })); assert.throws(() => approved(steps));
  const budget = proposal(); budget.limits = { timeoutMs: 120001 }; assert.throws(() => approved(budget));
  const huge = proposal(); huge.steps[0].request.assertions = Array.from({ length: 21 }, (_, index) => status('assert' + index)); assert.throws(() => approved(huge));
  assert.equal(resolveScenarioPath('/items/${id}', { id: 'http://external/a?b=1' }), '/items/http%3A%2F%2Fexternal%2Fa%3Fb%3D1');
  assert.throws(() => resolveScenarioPath('/items/${id}', { id: '..' }));
});

test('可信mock验证捕获、URL编码、两独立cookie jar、状态multiset和同目录重启', async t => {
  const { report, starts, requests, workspaces, manifest } = await mocked(t, 'pass'); complete(report, manifest);
  assert.equal(report.status, 'passed', JSON.stringify(report.checks.filter(check => !check.passed))); assert.equal(starts, 2); assert.equal(workspaces[0], workspaces[1]);
  assert.equal(requests.at(-1).path, '/items/A%2FB%3Fx%3D1');
  const race = requests.filter(request => request.path === '/claim'); assert.equal(race.length, 2); assert.equal(race[0].headers.cookie, 'app_session=alice'); assert.equal(race[1].headers.cookie, 'app_session=bob');
  assert.equal(JSON.parse(race[0].body).itemId, 'A/B?x=1'); assert.equal(report.binding.attemptId, execution.attemptId); assert.equal(report.terminationConfirmed, true);
});

test('错误候选、失败捕获、重启丢数据都保留完整断言且不能pass', async t => {
  for (const mode of ['all-fail', 'bad-capture', 'large-capture', 'lost-persistence', 'large-response', 'unsafe-cookie']) {
    const { report, manifest } = await mocked(t, mode); complete(report, manifest); assert.equal(report.status, 'failed'); assert.ok(report.checks.some(check => !check.passed));
  }
});

test('响应指数溢出不能变成null通过断言或捕获，嵌套JSON也整体无效', async t => {
  for (const { body, options } of [
    { body: '1e400', options: {} },
    { body: '-1e400', options: { captureOnly: true } },
    { body: '{"safe":1,"items":[{"amount":1e400}]}', options: { nested: true } },
  ]) {
    const { report, manifest } = await mocked(t, 'json-number:' + body, numberProposal(options)); complete(report, manifest);
    assert.equal(report.status, 'failed'); assert.equal(report.checks.find(check => check.id === 'number_status').passed, true);
    assert.equal(report.checks.find(check => check.id === 'CAP_number_amount').passed, false);
    for (const check of report.checks.filter(item => item.id === 'number_equals' || item.id === 'number_exists')) assert.equal(check.passed, false);
  }
  for (const value of [null, 1e300]) {
    const { report, manifest } = await mocked(t, 'json-number:' + JSON.stringify(value), numberProposal({ expected: value }));
    complete(report, manifest); assert.equal(report.status, 'passed');
  }
});

test('捕获展开后的请求正文仍受16KiB限制，错误后不再派发请求', async t=>{
  const raw=proposal();raw.steps[3].requests[0].body=Array.from({length:5},()=>({$var:'itemId'}));
  const {report,manifest,requests,starts}=await mocked(t,'expansion',raw);complete(report,manifest);
  assert.equal(report.status,'failed');assert.equal(requests.length,3);assert.equal(starts,1);
  assert.equal(report.checks.find(check=>check.id==='CAP_create_itemId').passed,true);
  assert.equal(report.checks.find(check=>check.id==='race_status_0').passed,false);
});

test('纯JSON清单/过期binding/未进入编码阶段不能启动，已知清单仍完整false', async t => {
  const { manifest } = approved();
  const forged = await runHttpScenarios({ manifest: JSON.parse(JSON.stringify(manifest)), files, rootDir: await directory(t), binding: execution }); assert.equal(forged.status, 'error'); assert.equal(forged.processes.length, 0);
  const stale = await runHttpScenarios({ manifest, files, rootDir: await directory(t), binding: { ...execution, specRevision: 'e'.repeat(64) } }); complete(stale, manifest); assert.ok(stale.checks.every(check => !check.passed));
  const control = createVerificationControl(), input = { proposal: proposal(), requirements: ['REQ1', 'REQ2'], binding: baseBinding }, approval = control.approve(input), before = compileManifest({ ...input, approval });
  const unstarted = await runHttpScenarios({ manifest: before, files, rootDir: await directory(t), binding: execution }); complete(unstarted, before); assert.equal(unstarted.processes.length, 0);
});

test('取消、超时、未知停止、撤销或源码变化禁止后续启动并保留false', async t => {
  for (const [mode, state] of [['cancel', 'cancelled'], ['timeout', 'timed_out'], ['unknown-stop', 'reconciliation_required'], ['revoke', 'failed'], ['tamper', 'failed'], ['bad-stop', 'failed']]) {
    const { report, starts, stops, requests, manifest } = await mocked(t, mode); complete(report, manifest); assert.equal(report.status, state, mode); assert.equal(starts, 1, mode); assert.equal(stops, 1, mode); assert.ok(report.checks.some(check => !check.passed));
    if (mode === 'timeout') { assert.equal(requests.length, 1); assert.equal(report.checks.find(check => check.id === 'SYS_START').passed, true); }
  }
});

test('最终源码读取期间或最终check回调撤销批准，完整业务成功仍不能发布passed', async t => {
  for (const mode of ['final-read-revoke', 'final-publish-revoke']) {
    const { report, manifest, starts, stops, revocations } = await mocked(t, mode); complete(report, manifest);
    assert.equal(revocations, 1); assert.equal(starts, 2); assert.equal(stops, 2);
    assert.equal(report.status, 'failed'); assert.equal(report.terminationConfirmed, true);
    assert.equal(report.checks.find(check => check.id === 'SYS_FINAL').passed, false);
    assert.ok(report.checks.filter(check => check.id !== 'SYS_FINAL').every(check => check.passed));
  }
});

test('非法signal或提前取消返回完整结果，不泄露取消原因', async t => {
  const { manifest } = approved();
  for (const signal of [null, {}, 1]) { const result = await runHttpScenarios({ manifest, files, rootDir: await directory(t), binding: execution, signal }); complete(result, manifest); assert.equal(result.status, 'error'); }
  const controller = new AbortController(); controller.abort('private cancellation reason');
  const result = await runHttpScenarios({ manifest, files, rootDir: await directory(t), binding: execution, signal: controller.signal }); complete(result, manifest); assert.equal(result.status, 'cancelled'); assert.equal(JSON.stringify(result).includes('private cancellation reason'), false);
});

const real = { skip: process.env.TASKFLOW_TEST_REAL_SANDBOX !== '1', timeout: 45000 };
test('真实MXC同版本检查 README 并执行已批准的项目测试，拒绝失败测试', real, async t => {
  const input = artifactProposal(), control = createVerificationControl(), approval = control.approve(input);
  const manifest = compileManifest({ ...input, approval });
  control.beginCoding(approval);
  const candidate = [
    { path: 'src/app.mjs', content: 'export async function createApp(){return {handle(){return {status:200,headers:{"content-type":"application/json"},body:"{}"}},close(){}}}' },
    { path: 'README.md', content: '# Fixture\n\n`src/app.mjs` is the HTTP entry.\nNode.js, SQLite, HTML, CSS and JavaScript.\nSet EXECUTION_SANDBOX_EXE, then run `npm start`. Open the printed localhost URL.\n' },
    { path: 'tests/core.test.mjs', content: [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { createApp } from "../src/app.mjs";',
      'test("runtime contract", async () => { assert.equal((await createApp()).handle().status, 200); });',
    ].join('\n') },
  ];
  const verify = async files => await runHttpScenarios({ manifest, files, rootDir: await directory(t), binding: execution, timeoutMs: 30000 });
  const passed = await verify(candidate);
  complete(passed, manifest);
  assert.equal(passed.status, 'passed', JSON.stringify(passed.checks.filter(item => !item.passed)));
  assert.equal(passed.checks.find(item => item.id === 'SYS_START').actual, '受控应用已启动');
  assert.equal(passed.checks.find(item => item.id === 'ARTIFACT_README').passed, true);
  assert.equal(passed.checks.find(item => item.id === 'ARTIFACT_suite').passed, true);
  assert.equal(passed.artifactProcesses[0].terminationConfirmed, true);
  assert.equal(passed.artifactProcesses[0].exitCode, 0);

  const broken = structuredClone(candidate);
  broken[2].content = broken[2].content.replace('status, 200', 'status, 404');
  const rejected = await verify(broken);
  complete(rejected, manifest);
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.terminationConfirmed, true);
  assert.equal(rejected.checks.find(item => item.id === 'ARTIFACT_suite').passed, false);
});

test('真实MXC错误候选不能以源码tests/pass marker代替批准HTTP断言', real, async t => {
  const { manifest } = approved(); const result = await runHttpScenarios({ manifest, files, rootDir: await directory(t), binding: execution, timeoutMs: 30000 }); complete(result, manifest);
  assert.equal(result.status, 'failed'); assert.ok(result.checks.some(check => check.id === 'login_a_status' && !check.passed)); assert.equal(result.terminationConfirmed, true);
  assert.ok(result.processes.length >= 1); assert.ok(result.processes.every(process => process.terminationConfirmed));
});

test('真实MXC响应1e400不能冒充null，整份JSON和标量捕获拒绝溢出', real, async t => {
  for (const { body, options } of [
    { body: '1e400', options: {} },
    { body: '-1e400', options: { captureOnly: true } },
    { body: '{"safe":1,"items":[{"amount":1e400}]}', options: { nested: true } },
  ]) {
    const { manifest } = approved(numberProposal(options));
    const candidate = [{ path: 'src/app.mjs', content: `export async function createApp(){return {handle(){return {status:200,headers:{"content-type":"application/json"},body:${JSON.stringify(body)}}}}}` }];
    const result = await runHttpScenarios({ manifest, files: candidate, rootDir: await directory(t), binding: execution, timeoutMs: 30000 }); complete(result, manifest);
    assert.equal(result.status, 'failed'); assert.equal(result.terminationConfirmed, true); assert.equal(result.processes.length, 1);
    assert.equal(result.checks.find(check => check.id === 'number_status').passed, true);
    assert.equal(result.checks.find(check => check.id === 'CAP_number_amount').passed, false);
    for (const check of result.checks.filter(item => item.id === 'number_equals' || item.id === 'number_exists')) assert.equal(check.passed, false);
  }
});

test('修订验收清单允许追加新场景，禁止删除步骤、移除需求覆盖或放宽已有断言', () => {
  const base = proposal();
  base.browser = {
    version: 1,
    sessions: ['main'],
    steps: [
      { id: 'open', op: 'goto', session: 'main', path: '/', requirementIds: ['REQ1'] },
      { id: 'seen', op: 'text', session: 'main', testId: 'undeclared-heading', value: 'Ready', requirementIds: ['REQ1', 'REQ2'] },
    ],
  };
  const extended = structuredClone(base);
  extended.browser.steps.push({ id: 'extra-check', op: 'visible', session: 'main', testId: 'extra-panel', value: true, requirementIds: ['REQ2'] });
  assert.doesNotThrow(() => assertNoAssertionRelaxation(base, extended));

  const deletedHttp = structuredClone(base);
  deletedHttp.steps.pop();
  assert.throws(() => assertNoAssertionRelaxation(base, deletedHttp), /不得删除已有验收步骤/u);

  const relaxedHttp = structuredClone(base);
  relaxedHttp.steps[0].request.assertions[0] = { id: 'login_a_status', op: 'statusIn', value: [200, 400, 500] };
  assert.throws(() => assertNoAssertionRelaxation(base, relaxedHttp), /不得删除或放宽已有断言/u);

  const deletedBrowser = structuredClone(base);
  deletedBrowser.browser.steps.pop();
  assert.throws(() => assertNoAssertionRelaxation(base, deletedBrowser), /不得删除已有浏览器断言/u);

  const relaxedBrowser = structuredClone(base);
  relaxedBrowser.browser.steps[1].value = 'Anything';
  assert.throws(() => assertNoAssertionRelaxation(base, relaxedBrowser), /不得放宽已有浏览器断言/u);
});

test('HTTP 契约字段校验指明出错步骤、断言编号及未知字段以便精准修复', () => {
  const bad = proposal();
  bad.steps[0].request.assertions.push({ id: 'bad_exists', op: 'jsonExists', path: '$.result', value: false });
  assert.throws(
    () => inspectVerificationProposal({ proposal: bad, requirements: ['REQ1', 'REQ2'], binding: baseBinding }),
    error => error.code === 'invalid_contract'
      && error.message.includes('契约对象包含未知字段或缺少必要字段')
      && error.message.includes('bad_exists')
      && error.message.includes('value'),
  );
});
