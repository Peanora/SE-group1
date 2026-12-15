import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkflowControlHandlers } from '../lib/agentic/workflow/controls.mjs';
import { currentTests, compareTests, attemptTests } from '../lib/agentic/reports/test-results.mjs';
import { prepareRework, recordRework } from '../lib/agentic/workflow/test-rework.mjs';
import { rewindCheckpoint, resetRewoundRun } from '../lib/agentic/delivery/checkpoint.mjs';

const failed = name => ({ name, passed: false });
const passed = name => ({ name, passed: true });
function fixture() {
  const cases = [failed('注册'), passed('查询'), failed('未重跑')];
  const api = { passed: 1, failed: 2, cases, failures: [{ name: '注册', message: 'expected 201, got 500' }] };
  return {
    id: 'test', status: 'failed', updatedAt: 'v1', automaticDelivery: { engine: 'agentic', status: 'failed', attempts: [] },
    workflowGraph: { nodes: ['planning', 'coding', 'api_test', 'e2e_test', 'release'].map(id => ({ id })) },
    nodeTraces: {
      planning: { status: 'passed' }, coding: { status: 'passed' },
      api_test: { status: 'failed', testSuite: api },
      e2e_test: { status: 'failed', testSuite: { passed: 0, failed: 1, cases: [failed('注册')] } },
      release: { status: 'pending' },
    },
  };
}

function request(run) {
  const before = currentTests(run);
  return {
    nodeId: 'coding', feedback: '修复注册事务', modelUsageConfirmed: true,
    reportSelection: { revision: before.revision, keys: before.rows.filter(row => row.name === '注册').map(row => row.key) },
  };
}

test('report rework validates the current tested revision, selected failures, model confirmation and affected steps', async () => {
  const run = fixture();
  const calls = [];
  const controls = createWorkflowControlHandlers({
    store: { getRun: () => ({ run }) }, activeControllers: new Map(),
    deliveryController: { available: true, retryStageNode: async (...args) => calls.push(args.at(-1)) },
  });
  const submit = params => controls.retryNode('project', run.id, { ...request(run), ...params });
  const { revision, keys } = request(run).reportSelection;
  const good = currentTests(run).rows.find(row => row.status === 'passed');
  for (const params of [
    { modelUsageConfirmed: false }, { feedback: ' ' }, { nodeId: 'e2e_test' }, { nodeId: 'release' },
    { reportSelection: { revision, keys: [] } }, { reportSelection: { revision, keys: [good.key] } },
    { reportSelection: { revision: 'older', keys } }, { reportSelection: { revision, keys: ['unknown'] } },
  ]) await assert.rejects(submit(params), err => [400, 409].includes(err.status));
  assert.equal(calls.length, 0);
  await submit({});
  assert.equal(calls.length, 1);
  const { feedback, rework } = calls[0];
  assert.match(feedback, /修复注册事务/u);
  assert.match(feedback, /expected 201, got 500/u);
  assert.match(feedback, /注册/u);
  assert.doesNotMatch(feedback, /未重跑/u);
  assert.deepEqual(rework.keys, keys);
  assert.equal(rework.target, 'coding');
  assert.equal(run.testReworks, undefined, 'only commit history when the checkpoint is accepted');
  const cp = rewindCheckpoint({ priorNodeTraces: run.nodeTraces, greenfieldSnapshot: {} }, 'coding', feedback);
  assert.equal(cp.greenfieldSnapshot.nodeNotes.coding, feedback);
  recordRework(run, rework);
  resetRewoundRun(run, cp, 'coding');
  assert.deepEqual(currentTests(run).rows, []);
  assert.equal(JSON.parse(JSON.stringify(run)).testReworks[0].before.rows.length, 4);
  assert.throws(() => recordRework(run, rework), err => err.status === 409);
});

test('compare by layer and exact case, retaining missing, skipped, new failures and regressions', () => {
  const before = currentTests(fixture());
  const after = attemptTests({
    http: { cases: [failed('查询'), passed('注册'), { ...passed('未重跑'), skipped: true }, failed('新增')] },
    browser: { cases: [failed('注册')] },
  });
  const diff = compareTests(before, after);
  assert.deepEqual(diff.map(d => d.change).sort(), ['fixed', 'newFailure', 'regression', 'stillFailing', 'unverified']);
  assert.equal(diff.find(d => d.change === 'fixed').before.detail, 'expected 201, got 500');
  assert.equal(compareTests(before, attemptTests({})).filter(d => d.change === 'unverified').length, 3);
  const repeated = attemptTests({ http: { cases: [passed('注册'), passed('注册')] } });
  assert.equal(compareTests(before, repeated).some(d => d.change === 'fixed'), false);
});

test('stale, pending and skipped suites cannot be used as fresh evidence, and missing cases keep their own error', () => {
  const run = fixture();
  run.nodeTraces.api_test.testSuiteCurrent = false;
  run.nodeTraces.e2e_test.status = 'pending';
  assert.equal(currentTests(run).rows.length, 0);
  const report = attemptTests({
    http: { skipped: true, cases: [passed('skip')] },
    browser: { failed: 1, failures: [{ name: '页面加载', message: '超时' }], notRun: 2 },
  });
  assert.equal(report.rows.filter(r => r.status === 'passed').length, 0);
  assert.equal(report.rows.find(r => r.name === '页面加载').detail, '超时');
  assert.equal(report.layers.find(layer => layer.id === 'e2e_test').skipped, 2);
});

test('a Playwright assertion and a business diagnosis describe one failing test', () => {
  const browser = { failed: 1, notRun: 1,
    cases: [failed('编辑日期'), { ...failed('删除'), skipped: true }],
    failures: [{ name: '编辑日期', message: 'Expected 1, got 0' }, { name: '编辑日期', message: '业务诊断：保存后未更新' }],
  };
  const before = attemptTests({ browser });
  assert.equal(before.layers[2].failed, 1);
  assert.equal(before.rows.length, 2);
  assert.match(before.rows[0].detail, /Expected 1[\s\S]*业务诊断/u);
  const changes = compareTests(before, attemptTests({ browser: { cases: [passed('编辑日期')] } }));
  assert.equal(changes.filter(d => d.change === 'fixed').length, 1);
});

test('repository runs compare the actual command, drop invalidated evidence and reject stale or delivered selections', () => {
  const run = fixture();
  run.executionMode = 'brownfield';
  run.nodeTraces = { coding: { status: 'passed' }, api_test: { status: 'failed' } };
  run.brownfieldState = { brownfield: {
    testResult: { ok: false, command: 'npm test', stderr: 'bad response', commitSha: 'a'.repeat(40) },
  } };
  const before = currentTests(run);
  const selection = { revision: before.revision, keys: [before.rows[0].key] };
  const { rework } = prepareRework(run, 'coding', '调整返回值', selection);
  assert.equal(rework.before.rows[0].name, 'npm test');
  assert.equal(rework.before.rows[0].detail, 'bad response');
  run.updatedAt = 'v2';
  assert.throws(() => recordRework(run, rework), err => err.status === 409);
  run.updatedAt = 'v1';
  run.automaticDelivery.status = 'completed';
  assert.throws(() => prepareRework(run, 'coding', '补充', selection), err => err.status === 409);
  run.nodeTraces.api_test.status = 'pending';
  assert.equal(currentTests(run).rows.length, 0);
});
