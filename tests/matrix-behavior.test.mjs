import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installWebShell } from '../lib/runtime/web-delivery.mjs';
import { runAcceptanceSuiteOnWorkspace } from '../lib/agentic/acceptance/runner.mjs';
import { assertNoHttpRelaxation } from '../lib/agentic/acceptance/validation.mjs';
import { collectLatestCandidateCases, evaluateRequirementMatrixRows } from '../lib/agentic/reports/matrix-verification.mjs';

const fault = { scenario: '独立连接持有写锁，核对内部异常映射及释放锁后的重试',
  expectedResult: '繁忙返回 503，内部异常映射为 500，不泄露堆栈且无部分写入；锁释放后合法写入成功。' };
function result(row, cases, viewport = 'api') {
  const plan = { id: 'TM-001', reqId: 'REQ-001', viewport, ...row };
  const record = { cases: cases.map(c => ({ name: '[REQ-001] [TM-001] ok', passed: true, recordedRequests: 1, ...c })) };
  const evidence = collectLatestCandidateCases([{ candidateCommit: 'a', sourceHash: 'b',
    [viewport === 'api' ? 'http' : 'browser']: record }]);
  return evaluateRequirementMatrixRows('REQ-001', [plan], evidence).results[0];
}

test('pagination, a case title, and inflated request counts cannot earn a lock and transaction failure row', () => {
  const wrong = result(fault, [{ recordedRequests: 36, omittedRequests: 36, requestLog: [] }]);
  assert.equal(wrong.status, 'untested');
  assert.match(wrong.reason, /503.*500/u);
  const generic = result(fault, [{ requestLog: [{ status: 503 }, { status: 500 }] }]);
  assert.equal(generic.status, 'untested');
  assert.match(generic.reason, /持锁/u);
});

test('observable HTTP results are matched across same-row cases, with or/negative and time-unit handling', () => {
  const first = { observations: { statuses: { 400: 1 } } };
  const row = { expectedResult: '字段错误返回 400，重号返回 409；响应在 500 ms 内，不能返回 500' };
  assert.equal(result(row, [first]).status, 'untested');
  assert.equal(result(row, [first, { requestLog: [{ status: 409 }] }]).status, 'verified');
  assert.equal(result({ expectedResult: 'HTTP 400 or 422' }, [first]).status, 'verified');
  assert.equal(result({ expectedResult: 'HTTP 400 or 422' }, [{ requestLog: [{ status: 200 }] }]).status, 'untested');
});

test('page refresh and sequential writes are not evidence of restart or overlapping writes', () => {
  for (const viewport of ['api', 'desktop']) {
    const row = { scenario: '重启服务后复核数据' };
    assert.equal(result(row, [{}], viewport).status, 'untested');
    assert.equal(result(row, [{ observations: { restartReads: 1 } }], viewport).status, 'verified');
  }
  const row = { scenario: '并发提交写请求' };
  assert.equal(result(row, [{}]).status, 'untested');
  assert.equal(result(row, [{ observations: { concurrentWrites: true } }]).status, 'verified');
});

test('an isolated SQLite ABORT needs the actual failed write and retry even without an explicit status or lock', () => {
  const rollback = { scenario: '在隔离数据库中使插入触发 SQLite ABORT，解除中止条件后重试。', expectedResult: '失败无部分写入，重试成功。' };
  const fake = { observations: { statuses: { 500: 1, 201: 1 }, retryWrites: 1 } };
  assert.equal(result(rollback, [fake]).status, 'untested');
  const real = { observations: { faults:{ abort:1 }, retriedFaults:{abort:1}, retryWrites:1, statuses:{500:1,201:1} } };
  assert.equal(result(rollback, [real]).status, 'verified');
  const wrong = { observations: { ...real.observations, retriedFaults:{busy:1}, faults:{abort:1,busy:1} } };
  assert.equal(result(rollback, [wrong]).status, 'untested');
  const unrelated = { scenario: '允许主动取消预约时中止表单提交' };
  assert.equal(result(unrelated,[{ requestLog:[{status:200}] }]).status, 'verified');
  const noLockCode = {scenario:'数据库繁忙，释放写锁后重试', expectedResult:'拒绝写入并在重试后成功'};
  assert.equal(result(noLockCode,[real]).status,'untested');
});

const prefix = `import test from 'node:test';
import assert from 'node:assert/strict';
import { resetApp, requestJson, restartApp } from './harness.mjs';`;
test('test repair cannot replace an injected fault with a normal request', () => {
  const testCode = prefix + `
test('x', async () => {
  const r = await requestJson('/api/example', {method:'POST', body:{x:1}, sqliteFault:'busy'});
  assert.equal(r.status, 503);
});`;
  assert.throws(() => assertNoHttpRelaxation(testCode, testCode.replace(", sqliteFault:'busy'", '')), /sqliteFault/u);
});

const appSource = `import { DatabaseSync } from 'node:sqlite';
export async function createApp({ databasePath }) {
  const db = new DatabaseSync(databasePath);
  db.exec('CREATE TABLE IF NOT EXISTS items(value TEXT)');
  return { async handle(req) {
    if (req.path === '/') return { status:200, headers:{'content-type':'text/html'},body:'<main>Ready</main>' };
    if (req.method === 'POST') {
      try { db.prepare('INSERT INTO items VALUES(?)').run(req.body); return {status:201,body:'{}'}; }
      catch(e) { return {status:e.errcode === 5 ? 503 : 500,body:'{}'}; }
    }
    return {status:200,headers:{'content-type':'application/json'},body:JSON.stringify(db.prepare('SELECT COUNT(*) AS n FROM items').get())};
  }, close(){db.close();} };
}`;

test('controlled real SQLite fault, rollback, retry, HTTP and Playwright restarts produce current evidence',
  { skip: process.env.TASKFLOW_TEST_REAL_SANDBOX !== '1', timeout: 120000 }, async t => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'taskflow-proof-'));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    await mkdir(path.join(workspace, 'src'));
    await writeFile(path.join(workspace, 'src', 'app.mjs'), appSource);
    await installWebShell({ workspace });
    const httpTestCode = prefix + `
test('[REQ-001] [TM-001] rollback and restart', async () => {
  await resetApp();
  const busy = await requestJson('/api/items',{method:'POST',body:{x:1},sqliteFault:'busy'});
  assert.equal(busy.status,503);
  const aborted = await requestJson('/api/items',{method:'POST',body:{x:2},sqliteFault:'abort'});
  assert.equal(aborted.status,500);
  const same = await requestJson('/api/items');
  assert.equal(same.status,200); assert.equal(same.json.n,0);
  const retry = await requestJson('/api/items',{method:'POST',body:{x:1}});
  assert.equal(retry.status,201);
  await restartApp();
  const saved = await requestJson('/api/items');
  assert.equal(saved.status,200); assert.equal(saved.json.n,1);
});`;
    const browserTestCode = `import { test, expect } from './fixtures.mjs';
test('[REQ-001] [TM-001] restart',async ({page,restartApp})=>{
  await page.goto('/');
  await expect(page.locator('main')).toHaveText('Ready');
  await restartApp();
  await expect(page.locator('main')).toHaveText('Ready');
});
test('[REQ-001] [TM-002] refresh',async ({page})=>{
  await page.goto('/');
  await page.reload();
  await expect(page.locator('main')).toHaveText('Ready');
});`;
    const suite = await runAcceptanceSuiteOnWorkspace({ workspace, httpTestCode, browserTestCode, timeoutMs: 90000 });
    assert.equal(suite.allPassed, true, JSON.stringify([suite.http.failures, suite.browserSuite.failures]));
    const { observations } = suite.http.cases[0];
    assert.deepEqual(observations.faults, { busy: 1, abort: 1 });
    assert.equal(observations.retryWrites, 1);
    assert.deepEqual(observations.retriedFaults, { busy: 1 });
    assert.equal(observations.restartReads, 1);
    assert.equal(result(fault, suite.http.cases).status, 'verified');
    assert.equal(result({ scenario: '服务重启后仍可查看' }, suite.browserSuite.cases, 'desktop').status, 'verified');
    assert.equal(suite.browserSuite.cases.length, 2);
    assert.ok(!suite.browserSuite.cases[1].observations?.restartReads);
  });
