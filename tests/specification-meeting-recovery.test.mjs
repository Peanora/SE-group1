import assert from 'node:assert/strict';
import test from 'node:test';
import { automaticUsage } from '../lib/automatic-usage.mjs';
import { Orchestrator } from '../lib/orchestrator.mjs';
import { hasUnresolvedMeetingRequests } from '../lib/specification-meeting-recovery.mjs';

test('a later settled pass on the same node and version releases dispatch while original usage stays unknown', () => {
  const binding = { runId: 'same', specRevision: 'current' };
  const original = { nodeId: 'proposals', startedAt: '2026-12-04T06:28:06.462Z', used: 1, requests: [{ usage: null }] };
  const later = { nodeId: 'proposals', startedAt: '2026-12-04T06:29:21.809Z', used: 1,
    requests: [{ usage: { inputTokens: 1, outputTokens: 2 } }] };
  const outcome = { status: 'passed', binding: { ...binding }, at: '2026-12-04T06:29:22.435Z', finishedAt: '2026-12-04T06:29:47.219Z' };
  const round = { binding, nodes: [{ id: 'proposals', status: 'passed', attempts: [outcome] }], modelRequests: { attempts: [original, later] } };
  const run = { specReview: { rounds: [round] } };
  assert.equal(hasUnresolvedMeetingRequests(run), false);
  const usage = automaticUsage(run, [], []).specification;
  assert.equal(usage.uncertainRequests, 1);
  assert.equal(usage.totalModelCalls, null);
  assert.deepEqual(usage.observedUsage, { inputTokens: 1, outputTokens: 2 });

  const changed = structuredClone(run);
  changed.specReview.rounds[0].nodes[0].attempts[0].binding.specRevision = 'stale';
  assert.equal(hasUnresolvedMeetingRequests(changed), true);
  const wrongNode = structuredClone(run);
  wrongNode.specReview.rounds[0].modelRequests.attempts[1].nodeId = 'checklist';
  assert.equal(hasUnresolvedMeetingRequests(wrongNode), true);
  original.used = null;
  assert.equal(hasUnresolvedMeetingRequests(run), true);
});

test('trusted terminal evidence and token usage are separate', () => {
  const request = { usage: null, terminationConfirmed: true };
  const run = { specReview: { rounds: [{ modelRequests: { attempts: [{ used: 1, requests: [request] }] } }] } };
  assert.equal(hasUnresolvedMeetingRequests(run), false);
  assert.equal(automaticUsage(run, [], []).specification.uncertainRequests, 1);
  request.terminationConfirmed = false;
  assert.equal(hasUnresolvedMeetingRequests(run), true);
});

test('native planning defaults upgrade only an untouched legacy engineering request budget', () => {
  const planner = { usesLocalCodex: () => true };
  const service = new Orchestrator({}, planner);
  const untouched = { automaticDelivery: {}, engineeringBudget: { maxCalls: 5, timeoutMs: 60000, totalTimeoutMs: 600000 },
    stages: [{ id: 'architecture', status: 'pending' }, { id: 'tasks', status: 'pending' }] };
  assert.deepEqual(service.engineeringBudget(untouched), { ...untouched.engineeringBudget, timeoutMs: 180000 });
  assert.deepEqual(service.engineeringBudget({ ...untouched, engineeringCalls: 1 }), untouched.engineeringBudget);
  assert.deepEqual(new Orchestrator({}, planner, { engineeringTimeoutMs: 60000 }).engineeringBudget(untouched), untouched.engineeringBudget);
  assert.equal(service.specificationBudget({}).timeoutMs, 120000);
  assert.equal(service.specificationBudget({ specificationBudget: { maxCalls: 4, timeoutMs: 90000 } }).timeoutMs, 90000);
});
