import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAgenticLlm } from '../lib/agentic/llm.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { appendNfrRowsToRtm } from '../lib/agentic/design-review.mjs';
import { buildIntegrationTestReport } from '../lib/agentic/reports.mjs';
import { executeBrownfieldNode } from '../lib/agentic/workflow/brownfield-nodes.mjs';
import { createPreviewAndArchiveHandlers } from '../lib/agentic/delivery/preview-service.mjs';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

test('OpenAI GPT-5 uses completion token limits without provider-specific thinking or temperature', async () => {
  const requests = [];
  for (const baseUrl of ['https://api.openai.com/v1', 'https://local.example/v1']) {
    const model = createAgenticLlm({
      config: { baseUrl, model: 'gpt-5.4-mini', reasoningEffort: 'low', thinking: 'disabled' },
      fetchImpl: async (_url, options) => {
        requests.push(JSON.parse(options.body));
        return Response.json({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] });
      },
    });
    await model.chat({ messages: [{ role: 'user', content: 'JSON' }], maxOutputTokens: 2048, jsonMode: true });
  }
  assert.equal(requests[0].max_completion_tokens, 2048);
  assert.equal(requests[0].reasoning_effort, 'low');
  assert.equal(requests[0].store, false);
  for (const key of ['temperature', 'thinking', 'max_tokens']) assert.ok(!(key in requests[0]));
  assert.equal(requests[1].max_tokens, 2048);
  assert.equal(requests[1].thinking.type, 'disabled');
});

test('OpenAI Chat tool requests use a supported reasoning mode without altering non-tool calls', async () => {
  const sent = [];
  const llm = createAgenticLlm({
    config: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.4', reasoningEffort: 'low' },
    fetchImpl: async (_url, { body }) => {
      sent.push(JSON.parse(body));
      return Response.json({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] });
    },
  });
  await llm.chat({ tools: [{ type: 'function', function: { name: 'list_files' } }], messages: [] });
  await llm.chat({ messages: [] });
  assert.equal(sent[0].reasoning_effort, 'none');
  assert.equal(sent[1].reasoning_effort, 'low');
});

test('a failed integrated exit gate blocks the source archive before reading any bytes', async () => {
  const run = { id: 'demo', automaticDelivery: { status: 'completed', delivery: { sha256: 'a'.repeat(64) },
    releaseVerification: { status: 'checks_passed' } }, integrationReport: { overallPassed: false } };
  const handlers = createPreviewAndArchiveHandlers({ archivePaths() { assert.fail('cannot reach disk'); } });
  await assert.rejects(handlers.download({}, run), { status: 409 });
});

test('a skipped or unexecuted browser case cannot be hidden by one passing case', () => {
  const report = buildIntegrationTestReport({
    rtm: { rows: [{ priority: 'P0', status: 'verified' }] },
    attempts: [{ selfCheck: { testsPassed: 1, ok: true }, http: { passed: 1 }, review: { verdict: 'pass' },
      browser: { passed: 1, failed: 0, notRun: 1, cases: [{ passed: true }, { skipped: true }] } }],
    releaseVerification: { status: 'checks_passed', coldStart: { skipped: false, httpStatus: 200 },
      http: { passed: 1 }, browserSuite: { passed: 1 } },
  });
  assert.equal(report.exitCriteria.e2e_not_skipped, false);
  assert.equal(report.overallPassed, false);
});

test('NFR verification uses matching measurements, not global HTTP counters', () => {
  const spec = { nonFunctionalRequirements: [
    { id: 'NFR-001', category: 'performance', requirement: 'list latency', testableClause: 'P95 < 300ms' },
    { id: 'NFR-002', category: 'usability', requirement: 'layout', testableClause: '390px no overflow' },
  ] };
  const testPlan = { testMatrix: [{ id: 'TM-001', reqId: 'NFR-001', viewport: 'api' }, { id: 'TM-002', reqId: 'NFR-002', viewport: 'desktop' }] };
  const run = cases => appendNfrRowsToRtm({ rows: [] }, { spec, testPlan, attempts: [{
    http: { passed: 1, failed: 0, latencyStats: { p95Ms: 900 }, cases },
    browser: { skipped: true, cases: [] },
  }] }).nfrRows;
  assert.deepEqual(run([{ name: 'unrelated', passed: true }]).map(r => r.status), ['untested', 'untested']);
  const sample = ms => [{ name: '[TM-001] latency', passed: true, requestDurationsMs: [ms, ms, ms] }];
  assert.equal(run(sample(900))[0].status, 'failed');
  assert.equal(run(sample(140))[0].status, 'verified');
  assert.equal(run([{ name: '[TM-001] empty check', passed: true }])[0].status, 'untested');
});

test('prompt ordinals survive rotation and checkpoint restoration; changed reports remain accessible', () => {
  const tracer = createPipelineTracer();
  const add = (to, i) => to.recordPrompt('meeting', { role: 'spec', purpose: 'seat-' + i, messages: [] });
  for (let n = 1; n <= 26; n++) add(tracer, n);
  const restored = createPipelineTracer({ initialNodeTraces: tracer.snapshot() });
  add(restored, 27);
  const calls = restored.snapshot().meeting.promptsSent;
  assert.equal(calls.at(-1).callIndex, 27);
  assert.equal(new Set(calls.map(c => c.callIndex)).size, calls.length);
  const report = { name: 'review-report-r1.md', nodeId: 'review', title: 'Review' };
  for (const content of ['failed', 'failed', 'passed']) restored.registerArtifact({ ...report, content });
  const files = restored.listArtifacts();
  assert.equal(files.find(a => a.name === report.name).content, 'passed');
  assert.equal(files.filter(a => a.content === 'failed').length, 1);
});

test('brownfield blocks an actual review defect and cannot mark absent E2E as passed', async () => {
  const patch = 'export const value = 1;';
  const ctx = { state: { brownfield: { diff: { patch, changedFiles: ['app.mjs'] }, headCommitSha: 'a'.repeat(40),
    testResult: { ok: true, command: 'npm test' } } }, run: {}, tracer: createPipelineTracer(), receipts: [],
  ac: new AbortController(), requirements: 'Return 2', resolveLlm: () => ({ chat: async () => ({
    content: JSON.stringify({ verdict: 'fail', summary: 'Wrong value', checklist: buildValidReviewChecklist(), issues: [{
      category: 'code_defect', severity: 'blocking', key: 'value', title: 'Expected 2', detail: 'Got 1',
      target: 'brownfield-diff.patch', evidence: { path: 'brownfield-diff.patch', startLine: 1, endLine: 1, quote: patch },
    }] }),
  }) }) };
  await assert.rejects(executeBrownfieldNode('review', { enabled: true }, ctx));
  assert.equal(ctx.state.review.verdict, 'fail');
  assert.equal(ctx.tracer.snapshot().review.status, 'failed');
  assert.match(ctx.tracer.listArtifacts().find(a => a.name === 'review-report-r1.md').content, /rework_code/u);
  await assert.rejects(executeBrownfieldNode('e2e_test', { enabled: true }, ctx));
  assert.equal(ctx.tracer.snapshot().e2e_test.status, 'failed');
});

test('standard automatic mode runs actual meeting even for a long numbered input', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-auto-meet-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const workflowGraph = createDefaultWorkflowGraphDraft({ projectId: 'workflow' });
  const purposes = [];
  const requirements = Array.from({ length: 12 }, (_, i) => 'REQ-' + String(i+1).padStart(3, '0') + ' Show a message').join('\n');
  const result = await runAgenticDelivery({ workflowGraph, requirements, rootDir, requirePrdApproval: false,
    workflowTemplate: 'standard', isPauseRequested: () => purposes.includes('meeting_moderator_converge'),
    llmForRole: () => ({ chat: async ({ purpose }) => {
      purposes.push(purpose);
      return { content: JSON.stringify({
        proposals: [{ topic: 'Message', detail: 'Show a message', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }],
        inScope: [{ id: 'PRD-001', title: 'Message', requirement: 'Show a message', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }],
        votes: [{ prdId: 'PRD-001', vote: 'agree' }],
      }), receipt: { purpose } };
    } }),
  });
  assert.ok(purposes.includes('meeting_moderator_converge'));
  assert.equal(result.status, 'paused');
  assert.equal(result.nodeTraces.meeting.status, 'passed');
  assert.ok(result.meeting.baseline?.baselineId);
});

test('the meeting treats a suggested P95 target as an open proposal until sourced, without losing real constraints', async () => {
  const { normalizeModeratorOutput } = await import('../lib/agentic/meeting.mjs');
  const { normalizeSpec } = await import('../lib/agentic/planning.mjs');
  const raw = { nonFunctionalRequirements: [
    { id: 'NFR-001', category: 'performance', requirement: '列表刷新', metric: 'P95 < 300ms',
      testableClause: '列表接口的 P95 响应时间小于 300ms。' },
    { id: 'NFR-002', category: 'reliability', requirement: '重启后记录不丢失', testableClause: '重启前后记录匹配' },
  ] };
  const unsupported = '变更后即时刷新。历史列表最多 300 件。重启后记录不丢失。';
  const proposal = normalizeModeratorOutput(raw, unsupported);
  assert.deepEqual(proposal.nonFunctionalRequirements.map(r => r.id), ['NFR-002']);
  assert.match(proposal.openIssues.find(r => r.source === 'unsourced_metric')?.detail ?? '', /300ms/u);
  assert.deepEqual(normalizeSpec(raw, unsupported).spec.nonFunctionalRequirements.map(r => r.id), ['NFR-002']);
  const original = '列表接口在 100 次请求下 P95 < 0.3 秒。重启后记录不丢失。';
  assert.equal(normalizeModeratorOutput(raw, original).nonFunctionalRequirements.length, 2);
  const rule = normalizeSpec(raw, original).spec.nonFunctionalRequirements[0];
  assert.match(rule.testableClause, /100 次请求/u);
  assert.match(normalizeSpec(raw, '列表接口 P95 ≤ 200ms').spec.nonFunctionalRequirements[0].testableClause, /≤ 200ms/u);
});

test('a P95 clause with an explicit sample size cannot pass on a handful of timings or a duplicate matrix link', () => {
  const check = (testableClause, requestDurationsMs) => appendNfrRowsToRtm({ rows: [] }, {
    spec: { nonFunctionalRequirements: [{ id: 'NFR-001', category: 'performance', requirement: 'latency', testableClause }] },
    testPlan: { testMatrix: ['TM-001', 'TM-002'].map(id => ({ id, reqId: 'NFR-001', viewport: 'api' })) },
    attempts: [{ http: { cases: [{ passed: true, name: '[NFR-001] latency', requestDurationsMs }] } }],
  }).nfrRows[0];
  const clause = '列表接口至少 100 次请求，P95 响应时间小于 300ms';
  const insufficient = check(clause, Array(60).fill(30));
  assert.equal(insufficient.status, 'untested');
  assert.match(insufficient.executionSummary, /60.*100/u);
  assert.equal(check(clause, Array(100).fill(299)).status, 'verified');
  assert.equal(check(clause, Array(100).fill(300)).status, 'failed');
  assert.equal(check('100 requests, P95 <= 300 ms', Array(99).fill(100)).status, 'untested');
  assert.match(check('所有修改在一个事务内完成', [30]).executionSummary, /事务.*证据/u);
});
