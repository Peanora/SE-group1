import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { createAgenticLlm } from '../lib/agentic/llm.mjs';

const raw = [
  '# 多角色库存审批流',
  '- **REQ-001 登录**：管理员登录后建立会话。',
  '- **REQ-002 审批**：库存扣减和审批必须在同一事务中完成。',
  '并发重复操作返回 409，不再次扣减库存。',
].join('\n');

const outline = {
  title: '审批', summary: '管理员确认库存变更', persistenceRequired: true,
  requirements: [
    { id: 'REQ-001', outcome: '登录' },
    { id: 'REQ-002', outcome: '审批', nonFunctionalRequirements: [{ requirement: '并发保护', testableClause: '重复审批返回 409' }] },
  ],
  dataModel: ['accounts', 'requests'], sharedRules: ['仅管理员可以审批'],
  apiIndex: [
    { method: 'POST', path: '/api/login', owner: 'REQ-001', intent: '登录' },
    { method: 'POST', path: '/api/requests/:id', owner: 'REQ-002', intent: '管理员审批' },
  ],
  uiFlows: ['登录再审批'], edgeCases: ['并发冲突'],
  journeys: [{ title: '审批', steps: ['登录', '审批'], reqIds: ['REQ-001', 'REQ-002'], expectedResult: '库存扣减一次' }],
};

// End at the existing human boundary. All model responses stay local.
async function reachSpec(t, respond, overrides = {}) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'outline-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const workflowGraph = createDefaultWorkflowGraphDraft({ projectId: 'outline' });
  // This suite explicitly exercises the source-only baseline, never an implicit
  // side effect of turning off the human confirmation step.
  workflowGraph.meetingMode = 'source';
  workflowGraph.nodes.find(n => n.id === 'spec').requireHumanApproval = true;
  const requests = [];
  const llmForRole = role => ({
    async chat(options) {
      requests.push({ ...options, role });
      const response = respond(options, requests.length);
      return {
        content: JSON.stringify(outline), finishReason: 'stop', ...response,
        receipt: { role, purpose: options.purpose, model: 'local-test', inputTokens: 32, outputTokens: 20, usageKnown: true },
      };
    },
  });
  const result = await runAgenticDelivery({
    projectId: 'outline', requirements: raw, rootDir, workflowGraph, llmForRole, ...overrides,
  });
  return { requests, result };
}

test('outline binds numbered source text and boundaries without spending model calls on votes', async t => {
  const { result, requests } = await reachSpec(t, () => ({}));
  assert.equal(result.status, 'awaiting_human', result.error);
  assert.deepEqual(requests.map(r => r.purpose), ['design_outline']);
  assert.equal(requests[0].maxOutputTokens, 8192);
  assert.equal(requests[0].messages[1].content, '## 原始用户需求快照\n' + raw);
  assert.equal(result.meeting.prd.inScope.length, 2);
  assert.deepEqual(result.spec.designBasis.links.map(row => row.requirementIds), [['REQ-001'], ['REQ-002']]);
  assert.equal(result.spec.requirements[0].title, '登录');
  assert.match(result.spec.requirements[1].description, /同一事务/u);
  assert.match(result.spec.sliceOutline.sourceNotes, /409/u);
  assert.deepEqual(result.spec.sliceOutline.outcomes, [['REQ-001'], ['REQ-002']]);
  assert.equal(result.spec.sliceOutline.routes[1].owner, 'REQ-002');
  assert.equal(result.spec.nonFunctionalRequirements[0].owner, 'REQ-002');
  assert.equal(result.spec.nonFunctionalRequirements[0].testableClause, '重复审批返回 409');
  assert.equal(result.nodeTraces.planning.status, 'pending');
  assert.equal(result.artifacts.filter(a => a.name === 'spec.json').length, 1);
});

test('a discussed SRS feeds the incremental design and maps reversed PRD IDs without extra model requests', async t => {
  const graph = createDefaultWorkflowGraphDraft({ projectId: 'outline' });
  graph.nodes.find(n => n.id === 'spec').requireHumanApproval = true;
  const respond = ({ purpose }) => {
    let content = {};
    if (purpose.startsWith('meeting_seat_')) {
      content = {
        stanceSummary: '三席共识',
        proposals: [
          { topic: '登录', detail: '管理员登录后建立会话', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] },
          { topic: '审批', detail: '库存扣减和审批必须在同一事务中完成', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] },
        ],
        risksAndQuestions: [],
        nonGoals: [],
      };
    }
    if (purpose.startsWith('meeting_critique_')) content = { critiques: [] };
    if (purpose === 'meeting_moderator_converge') {
      content = { projectTitle: '审批', inScope: [
        { id: 'PRD-030', title: '审批', requirement: '库存扣减和审批在同一事务中完成', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] },
        { id: 'PRD-004', title: '登录', requirement: '管理员登录后建立会话', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] },
      ] };
    }
    if (purpose.startsWith('meeting_vote')) content = { votes: ['PRD-030', 'PRD-004'].map(prdId => ({ prdId, vote: 'agree' })) };
    if (purpose === 'design_outline') {
      content = structuredClone(outline);
      content.requirements[0].prdId = 'PRD-004';
      content.requirements[1].prdId = 'PRD-030';
    }
    return { content: JSON.stringify(content) };
  };
  const { result, requests } = await reachSpec(t, respond, { workflowGraph: graph, requirePrdApproval: false });
  assert.equal(result.status, 'awaiting_human', result.error);
  const designs = requests.filter(r => !r.purpose.startsWith('meeting_'));
  assert.deepEqual(designs.map(r => r.purpose), ['design_outline']);
  assert.match(designs[0].messages[1].content, /MOD-PRD-030/u);
  assert.deepEqual(result.spec.designBasis.links.map(row => row.requirementIds), [['REQ-002'], ['REQ-001']]);
  for (const [node, names] of [['meeting', ['prd.md', 'srs.json']], ['spec', ['design-base.json', 'spec.json', 'spec.md']]]) {
    const hashes = result.nodeTraces[node].handoffToNext.artifactHashes;
    for (const name of names) assert.equal(hashes[name], result.artifacts.find(file => file.name === name).sha256, name);
  }
});

test('outline refuses a truncated response even if parseable and validates the corrected draft', async t => {
  const { result, requests } = await reachSpec(t, (_, n) => n === 1 ? { finishReason: 'length' } : {});
  assert.equal(result.status, 'awaiting_human', result.error);
  assert.deepEqual(requests.map(r => r.purpose), ['design_outline', 'design_outline_correct']);
  assert.equal(result.usage.calls, 2);
  assert.equal(result.spec.sliceOutline.journeys[0].title, '审批');
});

test('outline keeps valid fields while repairing a broken section without allowing unrelated rewrites', async t => {
  const broken = JSON.stringify(outline).replace('["并发冲突"]', '[missing]');
  const { result, requests } = await reachSpec(t, (_, n) => n === 1 ? { content: broken } :
    { content: JSON.stringify({ title: '被改写', edgeCases: ['重复审批冲突'] }) });
  assert.equal(result.status, 'awaiting_human', result.error);
  assert.equal(result.spec.title, outline.title);
  assert.deepEqual(result.spec.edgeCases, ['重复审批冲突']);
  assert.deepEqual(Object.keys(JSON.parse(requests[1].messages.at(-1).content).fields), ['edgeCases']);
});

test('outline cannot drop a source requirement or pass a broken draft to planning', async t => {
  const incomplete = { ...outline, requirements: outline.requirements.slice(0, 1) };
  const { result, requests } = await reachSpec(t, () => ({ content: JSON.stringify(incomplete) }));
  assert.equal(result.status, 'failed');
  assert.match(result.error, /omitted original REQ-002/u);
  assert.equal(requests.length, 2);
  assert.equal(result.nodeTraces.spec.status, 'failed');
  assert.equal(result.nodeTraces.planning.status, 'pending');
  assert.equal(result.spec, null);
});

test('outline rejects duplicate route patterns, explicit blockers and transport errors', async t => {
  const duplicate = { ...outline, apiIndex: [...outline.apiIndex, { ...outline.apiIndex[1], path: '/api/requests/{item}' }] };
  const duplicateRun = await reachSpec(t, () => ({ content: JSON.stringify(duplicate) }));
  assert.match(duplicateRun.result.error, /duplicate route/u);
  const blocker = await reachSpec(t, () => ({ content: '{"blocked":"needs user decision"}' }));
  assert.match(blocker.result.error, /needs user decision/u);
  assert.equal(blocker.requests.length, 1);
  const offline = await reachSpec(t, () => { throw new Error('offline'); });
  assert.equal(offline.result.status, 'failed');
  assert.equal(offline.requests.length, 1);
});

test('outline honors explicit PRD review and keeps the original lightweight specification path', async t => {
  const simple = await reachSpec(t, () => ({}), { requirements: 'Simple welcome page.' });
  assert.equal(simple.result.status, 'awaiting_human');
  assert.deepEqual(simple.requests.map(r => r.purpose), ['design_spec']);
  assert.equal(simple.result.meeting.mode, 'source');
  assert.equal(simple.requests.at(-1).purpose, 'design_spec');
  const gated = await reachSpec(t, () => ({}), { requirePrdApproval: true });
  assert.ok(gated.requests.some(r => r.purpose === 'meeting_moderator_converge'));
  assert.equal(gated.result.spec, null);
});

function setSpecLimit(t, limit) {
  const prior = process.env.LLM_MAX_TOKENS;
  process.env.LLM_MAX_TOKENS = limit;
  t.after(() => {
    if (prior === undefined) delete process.env.LLM_MAX_TOKENS;
    else process.env.LLM_MAX_TOKENS = prior;
  });
}

test('short design retries a length stop against the same baseline and records both calls', async t => {
  setSpecLimit(t, '15000');
  const { result, requests } = await reachSpec(t, (_, n) => n === 1
    ? { finishReason: 'length', content: '{"title":"unfinished' }
    : { content: '{"title":"待办","features":["完成待办"]}' }, { requirements: '完成待办' });
  assert.equal(result.status, 'awaiting_human', result.error);
  assert.deepEqual(requests.map(r => r.purpose), ['design_spec', 'design_spec_recover']);
  assert.deepEqual(requests.map(r => r.maxOutputTokens), [8192, 15000]);
  assert.ok(requests.every(r => r.jsonMode && r.role === 'spec' && r.useConfiguredReasoning));
  assert.deepEqual(requests[1].messages.slice(0, -1), requests[0].messages);
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /unfinished/u);
  assert.equal(result.spec.title, '待办');
  assert.equal(result.usage.calls, 2);
  assert.equal(result.nodeTraces.spec.promptsSent.length, 2);
  assert.ok(result.nodeTraces.spec.logs.some(log => log.category === 'spec_truncated'));
});

test('short design rejects even parseable length stops and respects a smaller configured limit', async t => {
  setSpecLimit(t, '3072');
  const { result, requests } = await reachSpec(t, () => ({ finishReason: 'length' }), { requirements: '完成待办' });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /截断.*3072/u);
  assert.deepEqual(requests.map(r => r.maxOutputTokens), [3072, 3072]);
  assert.equal(result.usage.calls, 2);
  assert.ok(!result.artifacts.some(file => file.name === 'spec.json'));
  assert.equal(result.nodeTraces.planning.status, 'pending');
});

test('short design does not retry unrelated JSON errors or issue a request for invalid settings', async t => {
  const invalid = await reachSpec(t, () => ({ content: 'not json' }), { requirements: '完成待办' });
  assert.match(invalid.result.error, /JSON/u);
  assert.equal(invalid.requests.length, 1);
  setSpecLimit(t, 'not-a-number');
  const config = await reachSpec(t, () => ({}), { requirements: '完成待办' });
  assert.match(config.result.error, /LLM_MAX_TOKENS/u);
  assert.equal(config.requests.length, 0);
});

test('outline model settings stay local to the outline request', async () => {
  const requests = [];
  const llm = createAgenticLlm({
    config: { baseUrl: 'https://example.invalid/v1', model: 'local', reasoningEffort: 'low' },
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return Response.json({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] });
    },
  });
  await llm.chat({ messages: [], purpose: 'design_outline', useConfiguredReasoning: true });
  await llm.chat({ messages: [], purpose: 'coding_layer_0_turn_1' });
  await llm.chat({ messages: [], purpose: 'verification' });
  assert.deepEqual(requests.map(r => r.reasoning_effort), ['low', undefined, undefined]);
});
