import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acceptanceRepairFeedback, runLightweightAcceptance, validateLightweightAcceptancePlan } from '../lib/lightweight-acceptance.mjs';
import { minimalEnv } from '../lib/managed-process.mjs';

const binding = { projectId: 'fixture', runId: 'fixture', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64),
  taskId: 'LIGHTWEIGHT', attemptId: 'attempt', candidateCommit: 'c'.repeat(40) };
const cases = [
  [7, 2, 'add', '9'], [7, 2, 'subtract', '5'], [-6, 7, 'multiply', '-42'], [7, 2, 'divide', '3.5'],
  [1000000, 1, 'add', '1000001'], [1000001, 1, 'add', '请输入范围内的整数'],
  [-1000000, -1000000, 'multiply', '1000000000000'], [0, 7, 'multiply', '0'], [-7, 2, 'divide', '-3.5'],
  [1, 7, 'subtract', '-6'], [1000000, -1000000, 'add', '0'], [7, 0, 'divide', '除数不能为零'],
];
function browserGroup(id, rows) {
  const session = 'operator', requirementIds = ['UI'];
  return { id, sessions: [session], steps: [{ id: `${id}-open`, session, requirementIds, op: 'goto', path: '/' },
    ...rows.flatMap(([left, right, operation, expected], index) => [
      { op: 'fill', testId: 'left', value: String(left) }, { op: 'fill', testId: 'right', value: String(right) },
      { op: 'select', testId: 'operation', value: operation }, { op: 'click', testId: 'calculate' },
      { op: 'text', testId: 'result', value: expected },
    ].map((step, i) => ({ id: `${id}-${index}-${i}`, session, requirementIds, ...step }))) ] };
}
function httpGroup(expected = 3.5) {
  return { id: 'calculate-http', sessions: [], steps: [
    { id: 'division', type: 'request', dependsOn: [], requirementIds: ['API'], request: { id: 'division-request', method: 'POST', path: '/api/calculate',
      body: { a: 7, b: 2, op: 'divide' }, assertions: [{ id: 'division-status', op: 'status', value: 200 }, { id: 'division-result', op: 'jsonEquals', path: '$', value: { result: expected } }] } },
    { id: 'zero-divisor', type: 'request', dependsOn: [], requirementIds: ['API'], request: { id: 'zero-request', method: 'POST', path: '/api/calculate',
      body: { a: 7, b: 0, op: 'divide' }, assertions: [{ id: 'zero-status', op: 'status', value: 422 }, { id: 'zero-error', op: 'jsonEquals', path: '$', value: { error: 'DIVIDE_BY_ZERO' } }] } },
  ] };
}
function plan({ browser = true, http = [httpGroup()] } = {}) {
  return { requirements: [{ id: 'API', criterion: 'HTTP 小数除法和除零返回不同契约。', evidence: ['http'] },
    ...(browser ? [{ id: 'UI', criterion: '使用控件完成算术操作和错误提示。', evidence: ['browser'] }] : [])],
  http, browser: browser ? [browserGroup('part-a', cases.slice(0, 6)), browserGroup('part-b', cases.slice(6))] : [], artifacts: [] };
}
const app = `import { readFile } from 'node:fs/promises';
export async function createApp() { return { async handle(req) {
  if (req.path === '/favicon.ico') return { status: 204, headers: {}, body: '' };
  const assets = { '/': ['index.html', 'text/html'], '/calculate.js': ['calculate.js', 'text/javascript'] };
  if (assets[req.path]) {
    const [name, kind] = assets[req.path];
    return { status: 200, headers: { 'content-type': kind }, body: await readFile(new URL('../public/'+name, import.meta.url), 'utf8') };
  }
  if (req.path === '/api/calculate' && req.method === 'POST') {
    const { a, b, op } = JSON.parse(req.body);
    const allowed = [a,b].every(n => Number.isInteger(n) && Math.abs(n) <= 1000000) && ['add','subtract','multiply','divide'].includes(op);
    const failure = !allowed ? 'INVALID_INPUT' : op === 'divide' && b === 0 ? 'DIVIDE_BY_ZERO' : null;
    const data = failure ? { error: failure } : { result: { add: a+b, subtract: a-b, multiply: a*b, divide: a/b }[op] };
    return { status: failure === 'INVALID_INPUT' ? 400 : failure ? 422 : 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) };
  }
  return { status: 404, headers: {}, body: '' };
} }; }`;
const files = [
  { path: 'src/app.mjs', content: app },
  { path: 'public/index.html', content: `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><label>第一个整数<input data-testid="left"></label><label>第二个整数<input data-testid="right"></label><label>运算<select data-testid="operation"><option value="add">加</option><option value="subtract">减</option><option value="multiply">乘</option><option value="divide">除</option></select></label><button data-testid="calculate">计算</button><output data-testid="result"></output><script src="/calculate.js" defer></script>` },
  { path: 'public/calculate.js', content: `const get = id => document.querySelector('[data-testid='+id+']');
get('calculate').addEventListener('click', async () => {
  const raw = ['left','right'].map(id => get(id).value);
  const target = get('result');
  if (!raw.every(value => /^-?\\d+$/.test(value))) { target.textContent = '请输入范围内的整数'; return; }
  const [a,b] = raw.map(Number);
  const operation = get('operation').value;
  if ([a,b].some(value => !Number.isInteger(value) || Math.abs(value) > 1000000)) { target.textContent = '请输入范围内的整数'; return; }
  if (operation === 'divide' && b === 0) { target.textContent = '除数不能为零'; return; }
  const response = await fetch('/api/calculate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ a, b, op: operation }) });
  const result = await response.json();
  target.textContent = response.ok ? result.result : result.error === 'DIVIDE_BY_ZERO' ? '除数不能为零' : '请输入范围内的整数';
});` },
];
const native = { skip: process.platform !== 'win32' || process.env.TASKFLOW_TEST_REAL_SANDBOX !== '1' || !process.env.EXECUTION_SANDBOX_EXE, timeout: 120000 };
async function run(t, definition, options = {}) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-light-accept-'));
  let keep = false;
  t.after(async () => {
    const relative = path.relative(path.resolve(os.tmpdir()), rootDir);
    assert.ok(relative.startsWith('taskflow-light-accept-') && !path.isAbsolute(relative) && path.basename(relative) === relative);
    if (!keep) await rm(rootDir, { recursive: true, force: true });
  });
  const report = await runLightweightAcceptance({ plan: definition, files, binding, rootDir, timeoutMs: 100000, ...options });
  keep = !report.terminationConfirmed;
  return report;
}

test('验证渠道来自同组实际断言，独立 HTTP 可以单独通过结构检查', () => {
  const original = plan(), first = validateLightweightAcceptancePlan(original);
  assert.equal(first.plan.browser.reduce((sum, group) => sum + group.steps.length, 0), 62);
  assert.ok(Object.isFrozen(first.plan.browser[0].steps[0]));
  assert.equal(validateLightweightAcceptancePlan(JSON.parse(JSON.stringify(first.plan))).planHash, first.planHash);
  assert.doesNotThrow(() => validateLightweightAcceptancePlan(plan({ browser: false })));
  original.requirements[0].evidence.push('browser');
  assert.throws(() => validateLightweightAcceptancePlan(original), { key: 'coverage/API/browser' });
  const smoke = plan({ browser: false });
  smoke.http[0].steps.length = 1;
  smoke.http[0].steps[0].request.assertions.length = 1;
  assert.throws(() => validateLightweightAcceptancePlan(smoke), { key: 'http/calculate-http/no-assertion' });
});

test('已取消时保留全部待执行分组，不启动受控程序', async t => {
  const report = await run(t, plan(), { signal: AbortSignal.abort() });
  assert.equal(report.status, 'cancelled');
  assert.equal(report.terminationConfirmed, true);
  assert.equal(report.groups.length, 0);
  assert.deepEqual(report.pendingGroups.map(group => group.id), ['calculate-http', 'part-a', 'part-b']);
});

test('a later local timeout preserves recorded behavior failures and attaches same-session actions', () => {
  const sourceHash = 'd'.repeat(64);
  const definition = plan();
  const [first, second] = definition.browser;
  first.steps.splice(2, 0, { id: 'unrelated-open', session: 'other', requirementIds: ['UI'], op: 'goto', path: '/other' });
  first.sessions.push('other');
  first.steps[1].value = '';
  const groups = [first, second].map(group => {
    const step = group.steps.find(item => item.op === 'text');
    const check = { id: `BROWSER-DESKTOP-${step.id}`, passed: false, expected: step.value, actual: '实际计算值不同' };
    return { id: group.id, channel: 'browser',
      report: { status: 'failed', binding, sourceHash, terminationConfirmed: true, processes: [], checks: [check] },
      failure: { owner: 'development', code: 'business_assertion_failed', key: `browser/${group.id}/${step.id}`, evidence: check } };
  });
  const timeout = { owner: 'budget', code: 'acceptance_group_timeout', key: 'browser/later/timeout' };
  const acceptance = { status: 'timed_out', terminationConfirmed: true, binding, sourceHash, failure: timeout, groups: [
    ...groups, { id: 'later', channel: 'browser', failure: timeout },
  ] };
  const frozen = validateLightweightAcceptancePlan(definition);
  const feedback = acceptanceRepairFeedback(acceptance, frozen);
  assert.equal(feedback.key, groups[0].failure.key);
  assert.equal(feedback.owner, 'development');
  assert.deepEqual(feedback.evidence.precedingOperations, [
    { id: 'part-a-open', op: 'goto' },
    { id: 'part-a-0-0', op: 'fill', testId: 'left', filledBlank: true },
    { id: 'part-a-0-1', op: 'fill', testId: 'right', filledBlank: false },
    { id: 'part-a-0-2', op: 'select', testId: 'operation' },
    { id: 'part-a-0-3', op: 'click', testId: 'calculate' },
  ]);
  assert.equal(feedback.evidence.expected, groups[0].failure.evidence.expected);
  assert.equal(groups[0].failure.evidence.precedingOperations, undefined);
  assert.deepEqual(feedback.related.map(item => item.key), [groups[1].failure.key]);

  assert.equal(acceptanceRepairFeedback({ ...acceptance, groups: acceptance.groups.slice(-1) }, frozen), null);
  assert.equal(acceptanceRepairFeedback({ ...acceptance, failure: { ...timeout, code: 'acceptance_timeout' } }, frozen), null);
  assert.equal(acceptanceRepairFeedback({ ...acceptance, status: 'cancelled' }, frozen), null);
  assert.equal(acceptanceRepairFeedback({ ...acceptance, terminationConfirmed: false }, frozen), null);
  assert.equal(acceptanceRepairFeedback({ ...acceptance, sourceHash: 'e'.repeat(64) }, frozen), null);
  assert.equal(acceptanceRepairFeedback(acceptance, { ...definition, browser: [] }), null);
});

test('an old browser failure with null observation cannot supply confirmed repair evidence', () => {
  const sourceHash = 'd'.repeat(64);
  const frozen = validateLightweightAcceptancePlan(plan());
  const group = frozen.plan.browser[0], step = group.steps.find(item => item.op === 'text');
  const prior = { owner: 'development', code: 'business_assertion_failed', key: `browser/${group.id}/${step.id}` };
  const acceptance = { status: 'failed', terminationConfirmed: true, sourceHash, binding, failure: prior, groups: [{
    id: group.id, channel: 'browser', failure: prior,
    report: { status: 'failed', terminationConfirmed: true, sourceHash, binding, processes: [], checks: [{
      id: `BROWSER-MOBILE-${step.id}`, passed: false, expected: step.value,
      actual: JSON.stringify({ operation: step.op, testId: step.testId, observed: null, currentGuardSatisfied: true, guardFailures: {} }),
    }] },
  }] };
  assert.equal(acceptanceRepairFeedback(acceptance, frozen), null);
});

test('same-origin navigation with no observation gets one fresh frozen-group run only after confirmed stop', () => {
  const moduleUrl = name => JSON.stringify(new URL(`../lib/${name}.mjs`, import.meta.url).href);
  const script = `
    import assert from 'node:assert/strict';
    import { mock } from 'node:test';
    import { browserScenarioPolicyHash } from ${moduleUrl('browser-scenario-contract')};
    let current, calls;
    mock.module(${moduleUrl('browser-scenarios')}, { namedExports: { browserScenarioPolicyHash, async runBrowserScenarios(options) {
      calls.push({ binding: options.binding, files: options.files, timeoutMs: options.timeoutMs });
      const retried = calls.length === 2;
      const actual = retried ? '/' : JSON.stringify({ operation: 'goto', testId: null, observed: current.observed ?? null,
        expected: current.expected ?? '/', currentGuardSatisfied: !current.guardFailed, guardFailures: current.guardFailed ? { console_error: 1 } : {} });
      return { status: retried ? 'passed' : 'failed', binding: options.binding, sourceHash: options.binding.sourceHash,
        manifestHash: options.binding.manifestHash, processes: [{ terminationConfirmed: !current.stopUnconfirmed }],
        checks: [{ id: 'BROWSER-DESKTOP-open', passed: retried, expected: '/', actual }] };
    } } });
    const { runLightweightAcceptance } = await import(${moduleUrl('lightweight-acceptance')});
    const plan = { requirements: [{ id: 'R1', criterion: 'Open the page and read the result.', evidence: ['browser'] }], http: [], artifacts: [],
      browser: [{ id: 'nav', sessions: ['session'], limits: { timeoutMs: 200 }, steps: [
        { id: 'open', session: 'session', requirementIds: ['R1'], op: 'goto', path: '/' },
        { id: 'read', session: 'session', requirementIds: ['R1'], op: 'visible', testId: 'result', value: true },
      ] }] };
    for (const scenario of [
      { status: 'passed', attempts: 2 },
      { status: 'failed', attempts: 1, observed: { sameTarget: false }, code: 'business_assertion_failed' },
      { status: 'failed', attempts: 1, expected: '/other', code: 'runner_incomplete' },
      { status: 'failed', attempts: 1, guardFailed: true, code: 'runner_incomplete' },
      { status: 'reconciliation_required', attempts: 1, stopUnconfirmed: true },
    ]) {
      current = scenario; calls = [];
      const result = await runLightweightAcceptance({ plan, files: [{ path: 'src/app.mjs', content: 'export function createApp() {}' }],
        rootDir: process.cwd(), binding: ${JSON.stringify(binding)}, timeoutMs: 1000 });
      assert.equal(result.status, scenario.status);
      assert.equal(calls.length, scenario.attempts);
      if (scenario.code) assert.equal(result.failure.code, scenario.code);
      if (scenario.attempts === 2) {
        assert.deepEqual(calls[0], calls[1]);
        assert.equal(result.groups[0].observationRetry.firstFailure.code, 'browser_observation_timeout');
        assert.equal(result.groups[0].observationRetry.firstReport.checks[0].passed, false);
        assert.equal(result.groups[0].report.checks[0].passed, true);
      }
    }
  `;
  const child = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-'],
    { input: script, encoding: 'utf8', env: minimalEnv(), timeout: 10000, windowsHide: true });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
});

test('同一固定候选的 HTTP 实际运行和 62 步 Edge 场景保留所有桌面和窄屏断言', native, async t => {
  const groups = [];
  const report = await run(t, plan(), { onGroup: group => { groups.push(group); } });
  assert.equal(report.status, 'passed', JSON.stringify(report.failure));
  assert.equal(report.terminationConfirmed, true);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].report.checks.find(check => check.id === 'zero-error').passed, true);
  for (const group of groups) {
    assert.equal(group.report.binding.candidateCommit, binding.candidateCommit);
    assert.equal(group.report.sourceHash, report.sourceHash);
    assert.ok(group.report.checks.every(check => check.passed));
  }
  assert.equal(groups.slice(1).flatMap(group => group.report.checks).filter(check => check.requirementIds?.includes('UI')).length, 124);
  assert.deepEqual(report.pendingGroups, []);
});

test('独立 HTTP 拒绝错误结果并记录稳定返工位置，无浏览器项目不启动浏览器', native, async t => {
  const report = await run(t, plan({ browser: false, http: [httpGroup(3)] }));
  assert.equal(report.status, 'failed');
  assert.equal(report.terminationConfirmed, true);
  assert.deepEqual(report.groups.map(group => group.channel), ['http']);
  assert.equal(report.failure.owner, 'development');
  assert.equal(report.failure.key, 'http/calculate-http/division');
  assert.deepEqual(report.failure.evidence.request.assertion.value, { result: 3 });
  assert.equal(report.groups[0].report.checks.find(check => check.id === 'zero-error').passed, true);
});
