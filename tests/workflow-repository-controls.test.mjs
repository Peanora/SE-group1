import test from 'node:test';
import assert from 'node:assert/strict';
import { compactRunForWire } from '../lib/core/run-projection.mjs';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { executeBrownfieldStateMachine } from '../lib/agentic/workflow/brownfield-runner.mjs';
import { createWorkflowControlHandlers } from '../lib/agentic/workflow/controls.mjs';

test('a repository meeting awaiting a human decision includes the exact PRD in the compact run', async () => {
  const prd = { inScope: [{ id: 'R1', title: '见原始条款' }] };
  const run = { status: 'awaiting_human', pendingHumanNodeId: 'meeting', executionMode: 'brownfield',
    nodeTraces: { meeting: { nodeId: 'meeting', meetingAudit: { prd, blockers: ['待核对'] } } } };
  const projected = await compactRunForWire(run, null, { compactTraces: true });
  assert.deepEqual(projected.nodeTraces.meeting.meetingAudit.prd, prd);
  const finished = await compactRunForWire({ ...run, status: 'completed' }, null, { compactTraces: true });
  assert.equal(finished.nodeTraces.meeting.meetingAudit.prd, undefined);
});

function inFlight(requireDecision = false) {
  const projectId = 'p';
  const runId = 'r';
  const workflowGraph = createDefaultWorkflowGraphDraft({ projectId, executionMode: 'brownfield' });
  if (requireDecision) workflowGraph.nodes.find(node => node.id === 'intake').requireHumanApproval = true;
  const run = { id: runId, projectId, workflowGraph, status: 'running', executionMode: 'brownfield',
    automaticDelivery: { status: 'running' }, currentNodeId: 'intake' };
  const attempts = [];
  const project = { id: projectId, source: { content: '增加一项简单的单元测试。' } };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let first = true;
  let calls = 0;
  const engine = {
    store: { getRun: () => ({ project, run }), recordNodeAttempt: (_, entry) => attempts.push(entry) },
    activeControllers: new Map(), pauseRequested: new Set(), emitSse() {},
    resolveLlm() { calls++; throw new Error('model unavailable'); },
    persistRun: async (pid, rid, mutate) => {
      assert.equal(pid, projectId);
      assert.equal(rid, runId);
      mutate(run);
      if (first) {
        first = false;
        started.resolve();
        await release.promise;
      }
    },
  };
  const handlers = createWorkflowControlHandlers(engine);
  const done = executeBrownfieldStateMachine(engine, { projectId, runId });
  return { handlers, started: started.promise, release: release.resolve, done, run, attempts, engine, calls: () => calls };
}

test('a human checkpoint publishes the actual node title and remains pending after persisting the decision request', async () => {
  const session = inFlight(true);
  const events = [];
  session.engine.emitSse = event => events.push(event);
  await session.started;
  session.release();
  const run = await session.done;
  assert.equal(run.status, 'awaiting_human');
  assert.equal(run.automaticDelivery.status, 'awaiting_human');
  assert.equal(run.pendingHumanNodeId, 'intake');
  assert.equal(run.controlMetrics.humanGates, 1);
  assert.equal(session.calls(), 0);
  const actual = events.find(event => event.data.status === 'awaiting_human');
  assert.ok(actual.data.message.includes(run.workflowGraph.nodes.find(node => node.id === 'intake').title));
});

test('repository stop aborts the active controller and prevents further models, even across a pending checkpoint', async () => {
  const session = inFlight();
  const { handlers, engine } = session;
  await session.started;
  const ac = engine.activeControllers.get('r');
  try {
    assert.equal(handlers.canStopRun('r'), true);
    await handlers.stopRun('p', 'r');
    assert.equal(ac.signal.aborted, true);
    assert.equal(handlers.canStopRun('r'), false);
  } finally { session.release(); }
  const run = await session.done;
  assert.equal(run.status, 'stopped');
  assert.equal(run.automaticDelivery.status, 'stopped');
  assert.equal(run.nodeTraces.intake.status, 'stopped');
  assert.equal(session.attempts.at(-1).status, 'stopped');
  assert.equal(session.calls(), 0);
  assert.equal(engine.activeControllers.size, 0);
  await assert.rejects(() => handlers.stopRun('p', 'r'), { status: 409 });
});

test('repository pause is visible as a request until a safe checkpoint, with no overlapping resume', async () => {
  const session = inFlight();
  const { handlers } = session;
  await session.started;
  try {
    await handlers.pauseRun('p', 'r');
    assert.equal(session.run.status, 'running');
    assert.equal(session.run.pauseRequested, true);
    await assert.rejects(() => handlers.resumeRun('p', 'r'), { status: 409 });
  } finally { session.release(); }
  const run = await session.done;
  assert.equal(run.status, 'paused');
  assert.equal(run.currentNodeId, 'meeting');
  assert.equal(run.pauseRequested, false);
  assert.equal(run.controlMetrics.pauses, 1);
  assert.equal(session.calls(), 0);
});

test('a failing repository node records its terminal trace and attempt instead of remaining in progress', async () => {
  const session = inFlight();
  await session.started;
  session.release();
  const run = await session.done;
  assert.equal(run.status, 'failed');
  assert.equal(run.nodeTraces.meeting.status, 'failed');
  assert.equal(session.attempts.at(-1).status, 'failed');
  assert.match(run.automaticDelivery.error, /model unavailable/);
});
