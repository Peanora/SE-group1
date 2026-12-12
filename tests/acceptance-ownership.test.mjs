import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeOutline } from '../lib/agentic/slices/outline.mjs';
import { compileIncrementalPlan } from '../lib/agentic/planning.mjs';
import { appendNfrRowsToRtm, runDesignReviewGate } from '../lib/agentic/design-review.mjs';
import { prepareSliceApi, sliceCases } from '../lib/agentic/acceptance/slice-cases.mjs';
import { detailInput } from '../lib/agentic/slices/design.mjs';

const source = [
  'REQ-001 登录后展示用户名称。',
  'REQ-002 管理员批准库存申请。',
  'REQ-003 展示待审批数并可按状态筛选。',
  'REQ-004 刷新后保留筛选状态。',
].join('\n');
const security = { category: 'security', requirement: '会话受保护。', testableClause: '登录返回 HttpOnly Cookie' };
const atomicity = { category: 'integrity', requirement: '审批和扣减库存原子执行。', testableClause: '重复审批仅成功一次，第二次返回 409' };
const raw = {
  title: 'Board', summary: 'Approval flow', persistenceRequired: true,
  sharedRules: ['One user per session'], dataModel: ['SQLite sessions and inventory'],
  requirements: [
    { id: 'REQ-001', nonFunctionalRequirements: [security] },
    { id: 'REQ-002', nonFunctionalRequirements: [atomicity] },
    { id: 'REQ-003', outcome: 'Filter' }, { id: 'REQ-004', outcome: 'Filter' },
  ],
  apiIndex: [
    { method: 'POST', path: '/login', intent: 'Sign in', owner: 'REQ-001' },
    { method: 'POST', path: '/approve', intent: 'Approve', owner: 'REQ-002' },
  ],
  uiFlows: ['Use list on desktop and 390px mobile'],
  journeys: [{ title: 'Approve', reqIds: ['REQ-001', 'REQ-002'], steps: ['Login', 'Approve'], expectedResult: 'Approved' }],
};
const json = data => ({ content: JSON.stringify(data), finishReason: 'stop' });
const row = (scenario, inputType = 'positive', viewport = 'api') => ({
  inputType, scenario, viewport, expectedResult: scenario + ' expected outcome',
});

test('basic acceptance preserves the specification but schedules one primary action per owner and one journey', async () => {
  const extra = { method: 'POST', path: '/logout', owner: 'REQ-001', intent: 'Sign out' };
  const { spec, specHash } = normalizeOutline({
    ...raw, apiIndex: [raw.apiIndex[0], extra, raw.apiIndex[1]],
    journeys: [...raw.journeys, { ...raw.journeys[0], title: 'Another flow' }],
  }, source, 'basic');
  const taskPlan = compileIncrementalPlan(spec);
  const calls = [];
  const llm = { stopOnFirstFailure: true, async chat({ purpose }) {
    calls.push(purpose);
    assert.equal(purpose, 'design_review_gate');
    return json({ verdict: 'pass', summary: 'checked', blockingFindings: [] });
  } };
  const review = await runDesignReviewGate({ llm, spec, specHash, requirements: source, taskPlan, schedule: taskPlan.schedule });
  assert.deepEqual(calls, ['design_review_gate']);
  assert.equal(review.verdict, 'pass');
  assert.equal(spec.requirements.length, 4);
  assert.equal(spec.sliceOutline.routes.length, 3);
  assert.equal(spec.nonFunctionalRequirements.length, 2);
  assert.deepEqual(review.testPlanReview.nfrCoverage.map(item => item.covered), [false, false]);
  const { testCases } = review.testPlan;
  assert.deepEqual(testCases.map(item => item.layer), ['api', 'api', 'e2e']);
  assert.deepEqual(testCases.slice(0, 2).map(item => item.operations), [['POST /login'], ['POST /approve']]);
  const { tasks } = taskPlan;
  const assigned = layer => tasks.map(task => sliceCases(tasks, testCases, task, layer, spec).length);
  assert.deepEqual(assigned('api'), [1, 0, 1, 0]);
  assert.deepEqual(assigned('e2e'), [0, 0, 0, 1]);
});

test('basic acceptance cannot substitute a successful setup or an error for the target outcome', async () => {
  const endpoints = ['/setup', '/target'].map(path => ({
    method: 'GET', path, responses: [{ status: 200 }, { status: 403 }],
  }));
  const spec = { sliceRules: ['rule'], apiContract: { version: 1, endpoints } };
  const setup = { path: '/setup', status: 200, equals: { ready: true } };
  const target = { path: '/target', status: 200 };
  const compile = checks => prepareSliceApi({
    ctx: { specResult: { spec }, basicAcceptance: true, stopOnFirstFailure: true },
    cases: [{ id: 'TC-001', reqIds: ['REQ-001'], layer: 'api', operations: ['GET /target'], checks }],
    saved: {},
  });
  await assert.rejects(compile([setup, target]), /observable outcome on the target/u);
  await assert.rejects(compile([setup, { ...target, status: 403 }]), /successful operation/u);
  await assert.rejects(compile([setup]), /omits approved operations/u);
  const { api } = await compile([setup, { ...target, equals: { state: 'approved' } }]);
  assert.equal(api[0].checks.at(-1).equals.state, 'approved');
});

test('cross-feature access checks keep their original owner and wait for the protected route', async () => {
  const outline = {
    ...raw, requirements: raw.requirements.map(({ id }) => ({ id })),
    apiIndex: [
      { method: 'POST', path: '/api/login', intent: 'Sign in', owner: 'REQ-001' },
      { method: 'GET', path: '/api/me', intent: 'Inspect session', owner: 'REQ-001' },
      { method: 'POST', path: '/api/equipments', intent: 'Admin only', owner: 'REQ-002' },
      { method: 'POST', path: '/api/requests', intent: 'Student only', owner: 'REQ-003' },
    ],
  };
  const { spec, specHash } = normalizeOutline(outline, source);
  const taskPlan = compileIncrementalPlan(spec);
  const llm = { stopOnFirstFailure: true, async chat({ messages, purpose }) {
    if (purpose === 'design_review_gate') return json({ verdict: 'pass', summary: 'checked', blockingFindings: [] });
    const input = JSON.parse(messages[1].content);
    if (purpose === 'design_review_matrix_TASK-001') {
      assert.ok(input.laterRoutes.some(route => route.startsWith('POST /api/equipments')));
      return json({ testMatrix: [
        { ...row('Login'), operations: ['EP-001'] }, row('GET /api/me without login', 'negative'),
        { ...row('Student may not add equipment', 'security'), operations: ['POST /api/equipments'] },
        row('Admin cannot POST /api/requests', 'boundary'),
      ] });
    }
    return json({ testMatrix: ['positive', 'negative', 'boundary'].map(type => row(input.requirements[0].title, type)) });
  } };
  const result = await runDesignReviewGate({ llm, spec, specHash, requirements: source, taskPlan, schedule: taskPlan.schedule });
  const cases = result.testPlan.testCases;
  const api = taskPlan.tasks.map(task => sliceCases(taskPlan.tasks, cases, task, 'api'));
  assert.deepEqual(api[0].map(item => item.id), ['TC-001', 'TC-002']);
  const deferred = api[2].filter(item => item.id === 'TC-003');
  assert.equal(deferred.length, 1);
  assert.deepEqual(deferred[0].reqIds, ['REQ-001']);
  assert.deepEqual(deferred[0].operations, ['POST /api/equipments']);
  assert.deepEqual(deferred[0].waitFor, ['REQ-002']);
  assert.ok(api[3].some(item => item.id === 'TC-004'));
  const ctx = { specResult: { spec, specHash }, runApiTest: true, runE2eTest: false, testCases: cases };
  const { checkPlannedExecution, bindOperations } = await import('../lib/agentic/slices/readiness.mjs');
  const units = api.map(rows => ({ api: rows, browserIds: [] }));
  checkPlannedExecution(ctx, units);
  assert.throws(() => checkPlannedExecution(ctx, units.slice(1)), /never executed/u);
  assert.throws(() => checkPlannedExecution(ctx, [...units, units[0]]), /Duplicate/u);
  assert.throws(() => bindOperations({ operations: ['POST /invented'] }, spec.requirements[0], spec), /outside/u);
  assert.throws(() => bindOperations(row('ambiguous'), spec.requirements[0], spec), /Identify/u);
});

function trial({ omit = false, strict = true, rejected = false } = {}) {
  const { spec, specHash } = normalizeOutline(raw, source);
  const taskPlan = compileIncrementalPlan(spec);
  const calls = [];
  const llm = {
    stopOnFirstFailure: strict,
    async chat({ messages, purpose }) {
      calls.push(purpose);
      const input = JSON.parse(messages[1].content);
      if (purpose === 'design_review_gate') {
        assert.equal(input.testMatrix.filter(r => r.reqId.startsWith('NFR-')).length, 2);
        return json({ verdict: rejected ? 'revise' : 'pass', summary: 'checked', blockingFindings: [] });
      }
      assert.equal(input.requirements.length + input.nfrs.length, 1);
      if (input.nfrs.length) {
        const rule = input.nfrs[0];
        if (omit && rule.category === 'security' && !purpose.endsWith('_correct')) return json({ testMatrix: [] });
        // Reproduce an earlier run: correct scenario, wrong echoed id.
        return json({ testMatrix: [{ ...row(rule.testableClause, 'boundary'), reqId: 'REQ-004' }] });
      }
      return json({ testMatrix: ['positive', 'negative', 'boundary'].map(type => row(input.requirements[0].title, type)) });
    },
  };
  const review = runDesignReviewGate({ llm, spec, specHash, requirements: source, taskPlan, schedule: taskPlan.schedule });
  return { calls, spec, specHash, taskPlan, review };
}

test('controller binds one acceptance goal at a time and assigns security and atomicity to different increments', async () => {
  const { review, spec, specHash, calls, taskPlan } = trial();
  const result = await review;
  assert.equal(result.verdict, 'pass');
  assert.deepEqual(calls, ['design_review_matrix_TASK-001', 'design_review_matrix_TASK-001_NFR-001',
    'design_review_matrix_TASK-003', 'design_review_matrix_TASK-003_NFR-002',
    'design_review_matrix_TASK-004', 'design_review_matrix_TASK-004_REQ-004', 'design_review_gate']);
  const tests = result.testPlan.testCases;
  const api = task => sliceCases(taskPlan.tasks, tests, task, 'api');
  const [service, page, approval, filter] = taskPlan.tasks;
  assert.deepEqual(api(service).at(-1).reqIds, ['REQ-001', 'NFR-001']);
  assert.deepEqual(api(approval).at(-1).reqIds, ['REQ-002', 'NFR-002']);
  assert.equal(api(page).length, 0);
  assert.equal(api(filter).length, 6);
  assert.ok(api(filter).every(item => item.reqIds.every(id => id.startsWith('REQ-'))));
  const ctx = { specResult: { spec, specHash }, runApiTest: true, runE2eTest: true, testCases: tests };
  const detail = detailInput(ctx, { task: service, tasks: taskPlan.tasks, units: [] });
  assert.deepEqual(detail.nonFunctionalRequirements.map(rule => rule.id), ['NFR-001']);
  assert.ok(detail.cases.some(tc => tc.title.includes('HttpOnly')));
  assert.ok(!detail.cases.some(tc => tc.title.includes('409')));
});

test('an empty quality test cannot pass or trigger downstream work in strict mode', async () => {
  const { calls, review } = trial({ omit: true });
  await assert.rejects(review, /NFR-001 未进入测试矩阵/u);
  assert.deepEqual(calls, ['design_review_matrix_TASK-001', 'design_review_matrix_TASK-001_NFR-001']);
});

test('only the missing rule is corrected and independent rejection remains final', async () => {
  const { calls, review } = trial({ omit: true, strict: false, rejected: true });
  await assert.rejects(review, /设计评审阻塞/u);
  assert.equal(calls.filter(purpose => purpose.endsWith('_correct')).length, 1);
  assert.equal(calls[2], 'design_review_matrix_TASK-001_NFR-001_correct');
  assert.equal(calls.at(-1), 'design_review_gate');
});

test('quality claims require an actual result for every bound case on the right layer in the last attempt', () => {
  const spec = { nonFunctionalRequirements: [{ ...security, id: 'NFR-001' }, { ...atomicity, id: 'NFR-002' }] };
  const testPlan = {
    testMatrix: [{ id: 'TM-A', reqId: 'NFR-001' }, { id: 'TM-B', reqId: 'NFR-002' }],
    testCases: [
      { id: 'TC-001', matrixId: 'TM-A', layer: 'api' },
      { id: 'TC-002', matrixId: 'TM-A', layer: 'e2e' },
      { id: 'TC-003', matrixId: 'TM-B', layer: 'api' },
    ],
  };
  const result = (id, passed = true) => ({ name: '[TC-00' + id + '] measured', passed });
  const status = (http, browser) => appendNfrRowsToRtm({ rows: [], markdown: '' }, {
    spec, testPlan, attempts: [{ http: { cases: [result(3)] } }, { http: { passed: 1, cases: http }, browser: { cases: browser } }],
  }).nfrRows.map(r => r.status);
  assert.deepEqual(status([result(7)], []), ['untested', 'untested']);
  assert.deepEqual(status([result(1), result(2)], []), ['untested', 'untested']);
  assert.deepEqual(status([result(1), result(3, false)], [result(2)]), ['verified', 'failed']);
  assert.deepEqual(status([result(1), result(3)], [{ ...result(2), skipped: true }]), ['untested', 'verified']);
  assert.deepEqual(status([result(1), result(3)], [result(2)]), ['verified', 'verified']);
});
