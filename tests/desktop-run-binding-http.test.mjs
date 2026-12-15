import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../server.mjs';
import { createDesktopWorkflows } from '../desktop/cli/workflow.mjs';
import { buildMockMeetingReply } from './helpers/meeting-fixtures.mjs';

const selection = { targetId: 'codex-local', model: 'local-test', executor: 'native', reasoningEffort: 'medium' };
const request = {
  mode: 'model', modelSelection: selection,
  automaticDelivery: { workflowTemplate: 'standard', requirePrdApproval: true, modelUsageConfirmed: true },
};

async function fixture(t, desktop) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'desktop-binding-'));
  const calls = [];
  const registry = { view: () => [{
    id: 'codex-local', configured: true, role: true, supportedEfforts: ['medium'], defaultModel: 'other',
  }] };
  const app = await startServer({
    dataDir, host: '127.0.0.1', port: 0, loadEnv: false, agentEnvironment: {}, teamEnabled: false,
    desktopToken: desktop ? 'offline' : undefined,
    agenticLlmForRole() { throw Error('Unexpected role fallback'); },
    desktopWorkflowModels: settings => ({
      select: createDesktopWorkflows(registry, settings).select,
      resolve(role, binding, run) {
        return { model: binding.model, async chat({ purpose }) {
          calls.push({ role, binding, id: run.id });
          const receipt = { role, purpose, model: binding.model, finishReason: 'stop', inputTokens: 10,
            outputTokens: 5, usageKnown: true, durationMs: 1, error: null };
          return { content: JSON.stringify(buildMockMeetingReply(purpose)), toolCalls: [], receipt };
        } };
      },
    }),
  });
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const headers = { 'content-type': 'application/json', 'x-taskflow-desktop': 'offline' };
  const post = (url, body) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const base = app.url + '/api/projects';
  const { project } = await (await post(base, { filename: 'req.md', content: 'Deliver the requested core feature.' })).json();
  return { calls, post, runs: base + '/' + project.id + '/runs', headers };
}

test('a regular HTTP controller does not accept a desktop selection even with a client-supplied header', async t => {
  const { calls, post, runs } = await fixture(t, false);
  assert.equal((await post(runs, request)).status, 403);
  assert.deepEqual(calls, []);
});

test('desktop launch binds the chosen model to the meeting and checks consent on start, rework and iteration', async t => {
  const { calls, post, runs, headers } = await fixture(t, true);
  assert.equal((await post(runs, { ...request, automaticDelivery: {} })).status, 400);
  const modelSelection = { ...selection, apiKey: 'must-never-be-accepted' };
  assert.equal((await post(runs, { ...request, modelSelection })).status, 400);
  assert.deepEqual(calls, []);
  const started = await post(runs, request);
  assert.equal(started.status, 201);
  const { run } = await started.json();
  assert.deepEqual(run.modelSelection, selection);
  const url = runs + '/' + run.id;
  let state;
  for (let attempt = 0; attempt < 200; attempt++) {
    state = await (await fetch(url + '/automatic-delivery', { headers })).json();
    if (['awaiting_prd_approval', 'failed'].includes(state.status)) break;
    await delay(50);
  }
  assert.equal(state.status, 'awaiting_prd_approval', state.error);
  assert.ok(calls.length > 1);
  for (const item of calls) assert.deepEqual(item, { id: run.id, role: 'spec', binding: selection });
  for (const action of ['/control/retry-node', '/automatic-delivery/iterate']) {
    const result = await post(url + action, { nodeId: 'meeting', modelSelection: selection });
    assert.equal(result.status, 400);
    assert.match(await result.text(), /模型用量/u);
  }
});
