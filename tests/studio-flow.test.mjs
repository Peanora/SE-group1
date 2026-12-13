import assert from 'node:assert/strict';
import test from 'node:test';
import { flowReturns, incrementOrder, linkedChecks, baselineState, stepStatus, executionOrder } from '../frontend/studio/dag/flow-model.ts';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { resolveScheduledLayers } from '../lib/agentic/workflow/scheduler.mjs';

test('the diagram follows the locked schedule, with the fixed greenfield acceptance sequence', () => {
  const graph = createDefaultWorkflowGraphDraft({ projectId: 'project' });
  const ids = graph.nodes.map(n => n.id);
  assert.deepEqual(executionOrder(null, ids), ids);
  const byId = Object.fromEntries(graph.nodes.map(item => [item.id, item]));
  byId.e2e_test.dependsOn = ['coding'];
  byId.api_test.dependsOn = ['e2e_test'];
  byId.review.dependsOn = ['api_test'];
  graph.nodes.reverse();
  assert.deepEqual(executionOrder({ workflowGraph: graph }, ids), ids);
  graph.executionMode = 'brownfield';
  graph.nodes.push({ ...byId.review, id: 'before-review', title: '人工核实', dependsOn: ['api_test'] });
  byId.review.dependsOn = ['before-review'];
  assert.deepEqual(executionOrder({ executionMode: 'brownfield', workflowGraph: graph }, ids), resolveScheduledLayers(graph).orderedIds);
  assert.equal(stepStatus({ nodeTraces: { release: { status: 'passed' } } },
    { releaseVerification: { status: 'checks_failed' } }, 'release'), 'failed');
});

test('only recorded corrections become return paths, without guessing a developer task', () => {
  assert.deepEqual(flowReturns({ automaticDelivery: { attempts: [{}, {}] } }), []);
  assert.deepEqual(flowReturns({ automaticDelivery: { attempts: [{ routing: 'rework_code' }] } }), []);
  const ad = { attempts: [{ routing: 'rework_code' }, { routing: 'accepted' }] };
  const run = {
    events: [{ stageId: 'api_test', retryFrom: 'e2e_test' }],
    automaticDelivery: ad, prdApproval: { history: [{ action: 'revise', round: 1 }, { action: 'approve', round: 2 }] },
  };
  assert.deepEqual(flowReturns(run).map(p => [p.from, p.to]), [
    ['prd', 'meeting'], ['review', 'coding'], ['e2e_test', 'api_test'],
  ]);
  assert.equal(flowReturns({ ...run, events: [{ retryFrom: null, stageId: 'review' }] }).at(-1).from, null);
});

test('the actual increment sequence uses commits first and keeps pending tasks separate', () => {
  const tasks = ['B', 'A', 'C'].map(id => ({ id }));
  const records = [{ taskIds: ['A'] }, { taskIds: ['B'] }, { taskIds: ['A'] }];
  assert.deepEqual(incrementOrder(tasks, records).map(t => t.id), ['A', 'B', 'C']);
  assert.equal(stepStatus({ status: 'failed' }, null, 'api_test'), 'pending');
  assert.equal(stepStatus({ workflowGraph: { nodes: [{ id: 'meeting', enabled: false }] } }, null, 'meeting'), 'skipped');
  assert.equal(stepStatus({ nodeTraces: { api_test: { status: 'failed' } } }, null, 'api_test'), 'failed');
});

test('linked checks count only explicit case identifiers, including skipped and failed cases', () => {
  const traces = {
    api_test: { testSuite: { cases: [
      { name: 'one [REQ-001] [REQ-001]', passed: true }, { name: 'two [REQ-0010]', passed: true },
      { name: 'three', reqIds: ['REQ-001'], passed: false }, { name: 'no binding', passed: true },
    ] } },
    e2e_test: { testSuite: { cases: [{ name: 'edge [REQ-001]', passed: false, notRun: true }] } },
  };
  const suites = linkedChecks(['REQ-001'], traces);
  assert.deepEqual(suites.map(s => [s.id, s.passed, s.failed, s.notRun]), [['api_test', 1, 1, 0], ['e2e_test', 0, 0, 1]]);
  assert.deepEqual(linkedChecks(['REQ-999'], traces), []);
});

test('the SRS is a document with a revision and approval, never a fabricated execution stage', () => {
  const run = { nodeTraces: { meeting: { status: 'passed', meetingAudit: { prd: { inScope: [{ id: 'PRD-001' }] } } } } };
  assert.equal(baselineState(run).label, '已生成');
  assert.equal(baselineState(run, { status: 'awaiting_prd_approval' }).label, '待确认');
  assert.equal(baselineState({}).label, '待生成');
  assert.equal(baselineState({ nodeTraces: { meeting: { status: 'skipped' } } }).label, '已跳过');
});
