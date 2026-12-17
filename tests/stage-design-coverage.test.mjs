import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDesignReviewOutput, runDesignReviewGate } from '../lib/agentic/design-review.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';

const spec = {
  title: 'List', persistenceRequired: true, dataModel: ['notes(id, text)'], apiRoutes: ['GET /api/list', 'POST /api/list'],
  uiFlows: ['Open list'], requirements: [{ id: 'REQ-001', title: 'Save note', description: 'Reject empty text and persist notes.' }],
};
const taskPlan = { source: 'supervised-stages', tasks: [{ id: 'TASK-001', title: 'Save',
  requirementIds: ['REQ-001'], writePaths: ['src/app.mjs', 'public/index.html', 'tests/notes.test.mjs'] }] };
const row = (id, inputType, scenario, expectedResult) => ({
  id, reqId: 'REQ-001', dimension: 'API', inputType, scenario, viewport: 'api', expectedResult,
});
const ok = row('TM-001', 'positive', 'submit a note', 'create and read back note');
const missing = [row('TM-002', 'negative', 'submit empty text', 'rejected, previous data unchanged'),
  row('TM-003', 'persistence', 'restart with one saved note', 'same note remains')];
const input = rows => ({ verdict: 'pass', summary: 'Everything passed', checklist: [], blockingFindings: [],
  testPlan: { testMatrix: rows, exitCriteria: [] } });
function exercise({ rows = [ok], additions = missing, failFast = false, qa = ['pass', 'pass'], settings = {} } = {}) {
  const purposes = [], audited = [];
  const llm = { async chat({ purpose, messages }) {
    purposes.push(purpose);
    let output;
    if (purpose === 'design_review_gate') output = input(rows);
    else if (purpose === 'design_review_test_plan_repair') output = { additions };
    else if (purpose === 'design_review_test_plan_audit') {
      audited.push(JSON.parse(messages[1].content).testPlan.testMatrix.length);
      const verdict = qa[audited.length - 1];
      output = typeof verdict === 'object' && verdict ? verdict : verdict ? { verdict, summary: 'QA', findings: [] } : {};
    } else throw Error('unexpected ' + purpose);
    return { content: JSON.stringify(output), receipt: { role: 'review', purpose, inputTokens: 5, outputTokens: 2 } };
  } };
  return { purposes, audited, result: runDesignReviewGate({ llm, requirements: 'List', spec, taskPlan, failFast, ...settings }) };
}

test('a staged design cannot accept a pass vote over missing case types or a QA veto', () => {
  const incomplete = normalizeDesignReviewOutput(input([ok]), { spec, taskPlan, qaReview: { verdict: 'pass' } });
  assert.equal(incomplete.verdict, 'revise');
  assert.ok(incomplete.blockingFindings.some(f => f.detail.includes('negative') && f.detail.includes('boundary')));
  assert.notEqual(incomplete.summary, 'Everything passed');
  const veto = normalizeDesignReviewOutput(input([ok, ...missing]), { spec, taskPlan, qaReview: { verdict: 'revise', summary: 'QA veto' } });
  assert.equal(veto.verdict, 'revise');
  assert.match(JSON.stringify(veto.blockingFindings), /QA veto/u);
});

test('repair adds missing cases without changing accepted rows, then asks QA to audit the final matrix', async () => {
  const { purposes, audited, result } = exercise();
  const report = await result;
  assert.deepEqual(purposes, ['design_review_gate', 'design_review_test_plan_audit', 'design_review_test_plan_repair', 'design_review_test_plan_audit']);
  assert.deepEqual(audited, [1, 3]);
  assert.deepEqual(report.testPlan.testMatrix, [ok, ...missing]);
  assert.equal(report.verdict, 'pass');
  assert.equal(report.testPlanReview.verdict, 'pass');
  assert.equal(report.usage.calls, 4);
  assert.equal(report.coverageRepair.status, 'passed');
  assert.match(report.designReviewMarkdown, /TM-003/u);
});

test('malformed patches, duplicate IDs, invented requirements, unchanged rows and QA veto never silently pass', async () => {
  for (const additions of [[], [{ ...missing[0], id: ok.id }, missing[1]], [{ ...missing[0], reqId: 'REQ-999' }, missing[1]],
    [{ ...missing[0], scenario: ok.scenario, expectedResult: ok.expectedResult }, missing[1]],
    [missing[0], { ...missing[1], expectedResult: '' }], [...missing, { ...ok, id: 'TM-004' }]]) {
    const { result } = exercise({ additions });
    const report = await result;
    assert.equal(report.verdict, 'revise');
    assert.deepEqual(report.testPlan.testMatrix, [ok]);
  }
  for (const verdict of ['revise', null]) {
    const { result } = exercise({ qa: ['revise', verdict] });
    const report = await result;
    assert.equal(report.verdict, 'revise');
    assert.ok(report.blockingFindings.length);
  }
});

test('fail-fast records gaps without any repair call; no correction for a complete valid plan', async () => {
  const first = exercise({ failFast: true });
  assert.equal((await first.result).verdict, 'revise');
  assert.equal(first.purposes.length, 2);
  const good = exercise({ rows: [ok, ...missing] });
  assert.equal((await good.result).verdict, 'pass');
  assert.equal(good.purposes.length, 2);
});

test('a missing or unusable matrix entry cannot gain a passing type by normalization', async () => {
  for (const bad of [{ inputType: 'unknown' }, { id: 'TM-002' }, { expectedResult: '未提供' }, { viewport: 'invented' },
    { scenario: missing[0].scenario, expectedResult: missing[0].expectedResult }, { reqId: 'REQ-900' }]) {
    const initial = exercise({ rows: [...missing, { ...ok, ...bad }], additions: [ok] });
    const report = await initial.result;
    assert.equal(report.verdict, 'pass');
    assert.deepEqual(report.coverageRepair.gaps, [{ reqId: ok.reqId, inputType: 'positive' }]);
    assert.deepEqual(initial.audited, [2, 3]);
    assert.deepEqual(report.testPlan.testMatrix, [...missing, ok]);
  }
  const partialVote = { verdict: 'pass', findings: [{ reqId: ok.reqId, missingTypes: ['negative'] }] };
  const incomplete = exercise({ rows: [ok, ...missing], qa: [partialVote], failFast: true });
  assert.equal((await incomplete.result).verdict, 'revise');
});

test('a missing NFR or a browser requirement only covered by HTTP needs a real desktop case and an independent vote', async () => {
  const nfr = { id: 'NFR-001', category: 'usability', requirement: '点击保存按钮后在页面显示确认反馈',
    testableClause: '在浏览器点击保存按钮后出现成功提示', metric: '提示可见', relatedPrdIds: ['REQ-001'] };
  const settings = { spec: { ...spec, nonFunctionalRequirements: [nfr] } };
  const addition = { ...row('TM-011', 'positive', '点击保存按钮', '页面显示成功提示'), reqId: nfr.id, dimension: 'UI', viewport: 'desktop' };
  for (const extra of [[], [{ ...ok, id: 'TM-010', reqId: nfr.id }]]) {
    const rows = [ok, ...missing, ...extra];
    const blocked = await exercise({ rows, settings, additions: [{ ...addition, viewport: 'api' }] }).result;
    assert.equal(blocked.verdict, 'revise');
    assert.equal(blocked.coverageRepair.status, 'rejected');
    const accepted = await exercise({ rows, settings, additions: [addition] }).result;
    assert.equal(accepted.verdict, 'pass');
    assert.deepEqual(accepted.testPlan.testMatrix, [...rows, addition]);
    assert.equal(accepted.usage.calls, 4);
  }
});

test('a revision waiting for review is not an execution error, a failed review still is', () => {
  const tracer = createPipelineTracer();
  tracer.startNode('design_review');
  tracer.finishNode('design_review', { status: 'pending', summary: '计划已更新，待复审。' });
  assert.equal(tracer.snapshot().design_review.logs.at(-1).level, 'info');
  tracer.startNode('design_review');
  tracer.finishNode('design_review', { status: 'failed', summary: '设计阻塞' });
  assert.equal(tracer.snapshot().design_review.logs.at(-1).level, 'error');
});
