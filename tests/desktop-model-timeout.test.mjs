import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAgenticLlm } from '../lib/agentic/llm.mjs';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { createDeliveryContext, cleanupDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { archivePrompt } from '../lib/agentic/delivery/prompt-archive.mjs';
import { recoverLegacyMeeting } from '../lib/agentic/delivery/legacy-meeting.mjs';
import { CODEX_MODEL_ENDPOINT } from '../lib/core/codex-provider.mjs';
import { executeBrownfieldNode } from '../lib/agentic/workflow/brownfield-nodes.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { rewindCheckpoint, buildCheckpointResumeTask } from '../lib/agentic/delivery/checkpoint.mjs';
import { buildMockMeetingReply } from './helpers/meeting-fixtures.mjs';

const model = 'local-test';
const request = { messages: [{ role: 'user', content: 'test' }] };
const baseUrl = 'https://example.invalid/v1';

test('CLI survives three minutes, explicit deadlines and API deadlines still abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [local, timeout, duration, aborted] of [
    [true, undefined, 180001, false], [true, undefined, 3600000, true],
    [true, 50, 51, true], [false, undefined, 180001, true],
  ]) {
    const pending = Promise.withResolvers();
    let signal;
    const send = (_, opts) => { signal = opts.signal; return pending.promise; };
    const controller = new AbortController();
    const llm = createAgenticLlm({
      config: { model, baseUrl, ...(local ? { cliFetch: send } : {}) }, fetchImpl: send, requestTimeoutMs: timeout,
    });
    const call = llm.chat({ ...request, signal: controller.signal });
    t.mock.timers.tick(duration);
    assert.equal(signal.aborted, aborted);
    controller.abort();
    assert.equal(signal.aborted, true);
    pending.reject(signal.reason);
    await assert.rejects(call, err => aborted ? err.code === 'model_timeout' : err.name === 'AbortError');
  }
});

const moderator = 'meeting_moderator_converge';
test('local CLI can complete after the default delivery deadline, explicit workflow limit wins', async t => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'tf-cli-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const budget of [undefined, { timeoutMs: 60000 }]) {
    const pending = Promise.withResolvers();
    const cliFetch = (_, { signal }) => {
      signal.addEventListener('abort', () => pending.reject(signal.reason));
      return pending.promise;
    };
    const ctx = await createDeliveryContext({
      requirements: 'demo', rootDir, budget, llmForRole: () => createAgenticLlm({ config: { model, baseUrl, cliFetch } }),
    });
    try {
      const call = ctx.guardedLlm('spec').chat(request);
      t.mock.timers.tick(1200000);
      pending.resolve(Response.json({ choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] }));
      if (budget) await assert.rejects(call, /delivery_timeout/);
      else assert.equal((await call).content, 'done');
    } finally { await cleanupDeliveryContext(ctx); }
  }
});

async function restoreArchive(rootDir, checkpoint) {
  const selection = { targetId: 'codex-local', model, reasoningEffort: 'medium' };
  const draft = await recoverLegacyMeeting(rootDir, checkpoint, selection);
  assert.equal(draft?.seatOutputs.length, 3);
  assert.equal(await recoverLegacyMeeting(rootDir, checkpoint, selection, 'rework'), null);
  const wrong = structuredClone(checkpoint);
  wrong.priorNodeTraces.meeting.promptIndex.at(-1).sha256 = 'a'.repeat(64);
  assert.equal(await recoverLegacyMeeting(rootDir, wrong, selection), null);
  return draft;
}

for (const scenario of ['resume', 'feedback', 'model', 'corrupt', 'legacy', 'archive']) {
  test('moderator failure and checkpoint retry / ' + scenario, async t => {
    const rootDir = await mkdtemp(path.join(tmpdir(), 'tf-moderator-'));
    t.after(() => rm(rootDir, { recursive: true, force: true }));
    const calls = [];
    let checkpoint;
    let fail = true;
    let originalMessages;
    const options = {
      projectId: 'project', runId: 'run', rootDir, requirements: 'Deliver the requested core feature.',
      workflowTemplate: 'standard', requirePrdApproval: true,
      savePrompt: (node, row) => archivePrompt(rootDir, node, row),
      onStageSnapshot(stage, snap) {
        if (stage === 'meeting') checkpoint = JSON.parse(JSON.stringify(snap));
      },
      llmForRole: role => ({
        model: !fail && scenario === 'model' ? 'changed' : model,
        baseUrl: CODEX_MODEL_ENDPOINT, reasoningEffort: 'medium',
        async chat({ purpose, messages }) {
          calls.push(purpose);
          const receipt = { role, model, purpose, durationMs: 1, inputTokens: 10, outputTokens: 5, usageKnown: true };
          if (purpose === moderator && fail) {
            originalMessages = messages;
            throw Object.assign(Error('timeout'), { code: 'model_timeout', receipt: { ...receipt, error: 'model_timeout' } });
          }
          if (purpose === moderator && ['resume', 'archive'].includes(scenario)) assert.deepEqual(messages, originalMessages);
          return { content: JSON.stringify(buildMockMeetingReply(purpose)), receipt };
        },
      }),
    };
    const first = await runAgenticDelivery(options);
    assert.equal(first.errorCode, 'model_timeout', first.error);
    assert.equal(calls.length, 7);
    assert.equal(checkpoint.greenfieldSnapshot.meetingDraft?.seatOutputs.length, 3);
    if (['legacy', 'archive'].includes(scenario)) delete checkpoint.greenfieldSnapshot.meetingDraft;
    if (scenario === 'archive') {
      checkpoint.greenfieldSnapshot.meetingDraft = await restoreArchive(rootDir, { ...checkpoint, requirements: options.requirements });
    }
    if (scenario === 'corrupt') checkpoint.greenfieldSnapshot.meetingDraft.seatOutputs.pop();
    const cp = rewindCheckpoint({ ...options, ...checkpoint }, 'meeting', scenario === 'feedback' ? 'new input' : '');
    const retry = buildCheckpointResumeTask('project', 'run', cp, cp);
    fail = false;
    calls.length = 0;
    const result = await runAgenticDelivery({ ...options, ...retry });
    assert.equal(result.status, 'awaiting_prd_approval', result.error);
    assert.equal(calls.length, ['resume', 'archive'].includes(scenario) ? 4 : 10);
    assert.equal(result.usage.calls, 7 + calls.length);
    if (scenario === 'resume') assert.equal(calls[0], moderator);
  });
}

test('repository meeting persists before convergence, resumes without double-counting', async () => {
  const calls = [];
  let saved;
  const ctx = {
    requirements: 'Deliver the requested core feature.', ac: new AbortController(), state: {},
    graph: {}, receipts: [], tracer: createPipelineTracer(),
    saveMeetingDraft: () => { saved = structuredClone(ctx.state.meetingDraft); },
    resolveLlm: () => ({ model, async chat({ purpose }) {
      calls.push(purpose);
      if (calls.length === 7) throw Error('timeout');
      const receipt = { purpose, model };
      ctx.receipts.push(receipt);
      return { content: JSON.stringify(buildMockMeetingReply(purpose)), receipt };
    } }),
  };
  await assert.rejects(executeBrownfieldNode('meeting', {}, ctx), /timeout/);
  assert.equal(saved.seatOutputs.length, 3);
  ctx.state = { meetingDraft: saved };
  await executeBrownfieldNode('meeting', {}, { ...ctx, startFromNodeId: 'meeting' });
  assert.equal(calls[7], moderator);
  assert.equal(ctx.receipts.length, 10);
  assert.equal(ctx.state.meetingDraft, undefined);
});
