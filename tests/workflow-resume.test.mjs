import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.mjs';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { withBrowserJourney, checkLocalColdStart } from './helpers/native-delivery.mjs';
import { createLocalSqliteRuntime, createMockLlmForRole } from './helpers/studio-fixture.mjs';

async function setup(t, intercept, beforeRuntime) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-stage-'));
  const factory = withBrowserJourney(createMockLlmForRole(), 'Demo');
  const calls = [];
  const runtime = createLocalSqliteRuntime();
  const app = await createApp({
    dataDir, agenticDeliveryDefault: true, agenticUseSandbox: false, agenticStartRuntime: options => { beforeRuntime?.(); return runtime(options); },
    agenticColdStartCheck: checkLocalColdStart(createLocalSqliteRuntime()), agenticRunBrowser: true, agenticVerifyArchive: true,
    agenticLlmForRole: role => ({ chat: async input => {
      calls.push(input.purpose);
      intercept?.(input);
      return factory(role).chat(input);
    } }),
  });
  t.after(async () => { await app.close(); await rm(dataDir, { force: true, recursive: true, maxRetries: 5 }); });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port + '/api/projects';
  const post = async (url, body, status) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data).slice(0, 360));
    return data;
  };
  const { project } = await post(base, { name: 'Demo', filename: 'req.md', content: 'Show a Demo home page.' }, 201);
  const root = base + '/' + project.id + '/runs';
  const graph = createDefaultWorkflowGraphDraft({ projectId: project.id });
  let url;
  const launch = async () => {
    const { run } = await post(root, { mode: 'model', workflowGraph: graph,
      automaticDelivery: { engine: 'agentic', modelUsageConfirmed: true, workflowTemplate: 'standard' } }, 201);
    url = root + '/' + run.id;
  };
  const read = async () => (await (await fetch(url)).json()).run;
  const settle = async () => {
    const end = Date.now() + 100_000;
    while (Date.now() < end) {
      const run = await read();
      if (run.status !== 'running') return run;
      await delay(110);
    }
    assert.fail('Timed out at ' + (await read()).automaticDelivery.phase);
  };
  const control = (op, data, status = 200) => post(url + '/control/' + op, data, status);
  const load = suffix => fetch(url + suffix);
  return { graph, calls, launch, read, settle, control, load };
}

test('the published graph keeps ten human gates and only repeats Review after a targeted revision', async t => {
  const { graph, calls, launch, settle, control } = await setup(t);
  for (const node of graph.nodes) node.requireHumanApproval = true;
  await launch();
  for (const node of graph.nodes) {
    const run = await settle();
    const id = node.id;
    const waiting = id === 'meeting' ? 'awaiting_prd_approval' : 'awaiting_human';
    assert.equal(run.status, waiting, id + ' / ' + run.automaticDelivery.error);
    if (id !== 'meeting') assert.equal(run.pendingHumanNodeId, id);
    assert.equal(run.nodeTraces[id].status, 'awaiting_approval');
    assert.equal(run.automaticDelivery.status, waiting);
    if (id === 'intake') assert.equal(calls.length, 0);
    if (id === 'spec') assert.ok(!run.approvals.spec);
    if (id === 'api_test') {
      assert.equal(calls.filter(x => x === 'playwright_planner').length, 0);
      await control('human-decision', { nodeId: 'release', action: 'approve' }, 409);
    }
    if (id === 'review') {
      const before = calls.length;
      await control('human-decision', { nodeId: id, action: 'revise', feedback: '核对首页的验收结果' });
      const repeated = await settle();
      assert.equal(repeated.pendingHumanNodeId, 'review', repeated.automaticDelivery.error);
      assert.deepEqual(calls.slice(before), ['independent_review']);
    }
    await control('human-decision', { nodeId: id, action: 'approve', feedback: '已核对' });
  }
  const done = await settle();
  assert.equal(done.status, 'completed', done.automaticDelivery.error);
  assert.equal(done.integrationReport.overallPassed, true);
  assert.equal(calls.filter(p => p === 'playwright_planner').length, 1);
  assert.equal(calls.filter(p => p.startsWith('coding_layer_')).length, 3);
  assert.equal(done.automaticDelivery.usage.calls, calls.length);
  assert.equal(done.automaticDelivery.attempts.length, 1);
  assert.equal(done.nodeTraces.review.status, 'passed');
  assert.ok(done.decisions.some(item => item.action === 'revise' && item.nodeId === 'review'));
});

test('a review service interruption resumes from the frozen browser result without replaying Dev or the tests', async t => {
  let interrupt = true;
  const { calls, launch, settle, control, read } = await setup(t, ({ purpose }) => {
    if (purpose === 'independent_review' && interrupt) {
      throw Object.assign(new Error('review service unavailable'), {
        receipt: { role: 'review', purpose, model: 'mock', usageKnown: false, error: 'network' },
      });
    }
  });
  await launch();
  const failed = await settle();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.nodeTraces.e2e_test.status, 'passed');
  assert.equal(failed.nodeTraces.review.status, 'failed');
  const prior = calls.length;
  interrupt = false;
  await control('retry-node', { nodeId: 'release' }, 409);
  assert.equal((await read()).status, 'failed');
  await control('retry-node', { nodeId: 'review', modelUsageConfirmed: true });
  const done = await settle();
  const retry = done.events.find(event => Object.hasOwn(event, 'retryFrom'));
  assert.equal(retry?.stageId, 'review');
  assert.equal(retry?.retryFrom, 'review');
  assert.equal(done.status, 'completed', done.automaticDelivery.error);
  assert.deepEqual(calls.slice(prior), ['independent_review']);
  assert.equal(done.automaticDelivery.usage.calls, failed.automaticDelivery.usage.calls + 1);
  assert.equal(done.automaticDelivery.usage.unknownUsageCalls, failed.automaticDelivery.usage.unknownUsageCalls);
  assert.equal(done.nodeTraces.review.inputContext.candidateCommit, failed.nodeTraces.e2e_test.inputContext.candidateCommit);
  assert.equal(done.automaticDelivery.releaseVerification.status, 'checks_passed');
});

test('incremental Dev retry starts at the interrupted task and preserves verified earlier work', async t => {
  let interrupted = false;
  const { launch, settle, control, calls } = await setup(t, ({ purpose }) => {
    if (!interrupted && purpose.startsWith('coding_layer_1_')) {
      interrupted = true;
      throw new Error('connection interrupted at second increment');
    }
  });
  await launch();
  const failed = await settle();
  assert.equal(failed.status, 'failed');
  assert.ok(interrupted);
  const first = failed.taskStatuses['TASK-001'].commitSha;
  assert.ok(first);
  const before = calls.length;
  await control('retry-node', { nodeId: 'coding', modelUsageConfirmed: true });
  const done = await settle();
  assert.match(calls[before], /^coding_layer_1_/u);
  assert.equal(done.status, 'completed', done.automaticDelivery.error);
  assert.equal(done.taskStatuses['TASK-001'].commitSha, first);
  assert.equal(calls.filter(p => p.startsWith('coding_layer_0_')).length, 1);
  assert.equal(done.layerCommits.length, 3);
});

test('the studio loads a compact live status and a single authorized local prompt without entire traces', async t => {
  const { graph, launch, settle, load } = await setup(t);
  graph.nodes.find(n => n.id === 'spec').requireHumanApproval = true;
  await launch();
  const run = await settle();
  const full = await (await load('/automatic-delivery')).json();
  const compact = await (await load('/automatic-delivery?compact=1')).json();
  assert.ok(full.nodeTraces.spec);
  assert.equal(compact.status, full.status);
  assert.equal(compact.updatedAt, run.updatedAt);
  assert.equal(compact.downloadAvailable, full.downloadAvailable);
  assert.ok(!('nodeTraces' in compact));
  assert.ok(!('spec' in compact));
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length / 3);
  const index = run.nodeTraces.spec.promptIndex;
  assert.ok(index.length);
  assert.ok(!('userPrompt' in index[0]));
  const response = await load('/prompts/spec/' + index[0].callIndex);
  assert.equal(response.status, 200);
  const { prompt } = await response.json();
  assert.equal(prompt.purpose, index[0].purpose);
  assert.match(prompt.userPrompt, /Demo/iu);
  assert.ok(prompt.systemPrompt.length > 20);
  assert.equal((await load('/prompts/spec/999999')).status, 404);
  assert.equal((await load('/prompts/release/1')).status, 404);
  assert.equal((await load('/prompts/spec/1.json')).status, 404);
});

test('retrying the API stage or the browser stage replays frozen scripts without authoring them again', async t => {
  let interrupt = true;
  const { calls, launch, settle, control } = await setup(t, ({ purpose }) => {
    if (purpose === 'independent_review' && interrupt) throw new Error('review service unavailable');
  });
  await launch();
  const first = await settle();
  assert.equal(first.status, 'failed');
  assert.equal(first.nodeTraces.e2e_test.status, 'passed');
  for (const nodeId of ['api_test', 'e2e_test']) {
    const start = calls.length;
    if (nodeId === 'e2e_test') interrupt = false;
    await control('retry-node', { nodeId, modelUsageConfirmed: true });
    const next = await settle();
    assert.equal(next.status, interrupt ? 'failed' : 'completed', next.automaticDelivery.error);
    assert.deepEqual(calls.slice(start), ['independent_review']);
    assert.equal(next.nodeTraces.e2e_test.status, 'passed');
    assert.equal(next.nodeTraces.e2e_test.inputContext.candidateCommit, first.nodeTraces.e2e_test.inputContext.candidateCommit);
    assert.notEqual(next.nodeTraces[nodeId].startedAt, first.nodeTraces[nodeId].startedAt);
  }
});

test('API retry restores the authored HTTP modules after the runtime fails to start', async t => {
  let armed = false;
  const { launch, calls, settle, control } = await setup(t, input => {
    if (input.purpose.startsWith('generate_http')) armed = true;
  }, () => { if (armed) throw new Error('injected HTTP test runtime interruption'); });
  await launch();
  const interrupted = await settle();
  assert.equal(interrupted.status, 'failed');
  assert.equal(interrupted.nodeTraces.coding.status, 'passed');
  assert.ok(armed);
  const prior = calls.length;
  armed = false;
  await control('retry-node', { nodeId: 'api_test', modelUsageConfirmed: true });
  const done = await settle();
  assert.equal(done.status, 'completed', done.automaticDelivery.error);
  assert.equal(calls.slice(prior).filter(p => p.includes('http_script') || p.startsWith('coding_')).length, 0);
  assert.equal(done.nodeTraces.api_test.status, 'passed');
  assert.ok(done.nodeTraces.api_test.logs.some(l => l.message.includes('恢复已校验的接口脚本批次')));
});
