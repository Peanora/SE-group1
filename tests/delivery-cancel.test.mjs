import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { buildValidCodingChecklist } from './helpers/b-review-fixtures.mjs';

const APP = 'export function createApp() { return { handle: () => ({ status: 200, body: "ok" }) }; }';
const HTTP_TEST = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { requestJson } from "./harness.mjs";',
  'test("[REQ-001] homepage", async () => { assert.equal((await requestJson("/")).status, 200); });',
].join('\n');

function normalModelResponse(role, purpose) {
  if (role === 'spec' && purpose === 'design_spec') {
    return { content: JSON.stringify({ requirements: [{ id: 'REQ-001', title: 'Homepage', description: 'GET / returns HTTP 200' }] }) };
  }
  if (role === 'coding') return {
    toolCalls: [
      { id: 'write', name: 'write_file', arguments: { path: 'src/app.mjs', content: APP } },
      { id: 'finish', name: 'finish', arguments: { summary: 'Done', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', APP, 1) } },
    ],
    content: '', finishReason: 'tool_calls',
  };
  if (role === 'verification') return { content: JSON.stringify({ httpTestCode: HTTP_TEST }) };
  assert.fail(`Unexpected downstream call ${role}/${purpose}`);
}

function waitForAbort(signal) {
  signal.throwIfAborted();
  return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
}

async function cancelDelivery(t, phase, runOptions = {}) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'delivery-cancel-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const controller = new AbortController();
  const calls = [];
  const stop = () => controller.abort(new Error(`cancel while ${phase} is active`));
  const result = await runAgenticDelivery({
    rootDir, requirements: 'GET / returns HTTP 200', workflowTemplate: 'fast',
    enableRequirementsMeeting: phase === 'meeting',
    executable: null, useSandbox: false, runBrowser: false, verifyArchive: false,
    signal: controller.signal,
    llmForRole: role => ({
      async chat({ purpose, signal }) {
        calls.push({ role, purpose });
        if (phase === 'meeting' && purpose.startsWith('meeting_seat_')) {
          if (calls.length === 1) setImmediate(stop);
          return waitForAbort(signal);
        }
        if (phase === 'coding' && role === 'coding') {
          assert.ok((await readdir(rootDir)).some(name => name.startsWith('agentic-candidate-')));
          stop();
          return waitForAbort(signal);
        }
        const response = normalModelResponse(role, purpose);
        return { ...response, receipt: { role, purpose, model: 'fixture', inputTokens: 1, outputTokens: 1 } };
      },
    }),
    ...runOptionsForCancel(runOptions, stop),
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.aborted, true, result.error);
  assert.equal(result.phase, phase);
  assert.match(result.error, new RegExp(`cancel while ${phase} is active`, 'u'));
  assert.equal(result.delivery, null);
  assert.equal(result.zipBytes, null);
  assert.equal(result.nodeTraces.release.attempt, 0);
  const summary = result.artifacts.find(artifact => artifact.name === 'executive-summary.md');
  assert.equal(summary.stageId, 'export');
  assert.match(summary.content, /\*\*Cancelled\*\*/u);
  assert.deepEqual(await readdir(rootDir), [], 'candidate, verification and script workspaces were all removed');
  return { calls, result };
}

function runOptionsForCancel(options, stop) {
  return options.startRuntime ? { startRuntime: args => options.startRuntime(args, stop) } : {};
}

test('cancelling active meeting seats stops before spec and coding', { timeout: 30_000 }, async t => {
  const { calls, result } = await cancelDelivery(t, 'meeting');
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.purpose.startsWith('meeting_seat_')));
  assert.equal(result.nodeTraces.meeting.status, 'failed');
  assert.equal(result.nodeTraces.spec.attempt, 0);
  assert.equal(result.nodeTraces.coding.attempt, 0);
  assert.equal(result.usage.unknownUsageCalls, 3);
});

test('cancelling an active coding model call removes the candidate and stops before API testing', { timeout: 30_000 }, async t => {
  const { calls, result } = await cancelDelivery(t, 'coding');
  assert.deepEqual(calls.map(call => call.role), ['spec', 'coding']);
  assert.equal(result.nodeTraces.coding.status, 'failed');
  assert.equal(result.nodeTraces.api_test.attempt, 0);
});

test('cancelling during an API request stops the runtime and removes the verification workspace', { timeout: 30_000 }, async t => {
  let requests = 0;
  let stops = 0;
  const { calls, result } = await cancelDelivery(t, 'api_test', {
    async startRuntime({ workspace }, cancel) {
      const workspaceName = path.basename(workspace);
      assert.match(workspaceName, /^agentic-(?:candidate|verify)-/u);
      const verifying = workspaceName.startsWith('agentic-verify-');
      const server = createServer((_request, response) => {
        if (verifying) {
          requests += 1;
          cancel();
        }
        response.end('{}');
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      return {
        url: `http://127.0.0.1:${server.address().port}`,
        async stop() {
          if (verifying) stops += 1;
          server.closeAllConnections();
          await new Promise(resolve => server.close(resolve));
          return { status: 'stopped', exitCode: 0, stopAcknowledged: true, terminationConfirmed: true, sourceUnchanged: true };
        },
      };
    },
  });
  assert.deepEqual(calls.map(call => call.role), ['spec', 'coding', 'verification']);
  assert.equal(requests, 1);
  assert.equal(stops, 1);
  assert.equal(result.nodeTraces.api_test.status, 'failed');
  assert.equal(result.nodeTraces.review.attempt, 0);
});
