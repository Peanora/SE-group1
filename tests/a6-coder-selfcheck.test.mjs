import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAgenticCoder } from '../lib/agentic/coder.mjs';
import { runCandidateNodeTests } from '../lib/agentic/coder/self-check.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { buildValidCodingChecklist } from './helpers/b-review-fixtures.mjs';

function createLocalMockRuntime() {
  return async function startRuntime({ workspace }) {
    const appPath = path.join(workspace, 'src', 'app.mjs');
    const mod = await import(`${pathToFileURL(appPath).href}?t=${Date.now()}-${Math.random()}`);
    const app = await mod.createApp({ databasePath: path.join(workspace, '.platform', 'tmp', 'app.sqlite') });
    const server = http.createServer(async (req, res) => {
      const out = await app.handle({ method: req.method, path: req.url, headers: {}, body: '' });
      res.writeHead(out.status, out.headers || {});
      res.end(out.body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
      url: `http://127.0.0.1:${server.address().port}`,
      pid: process.pid,
      async stop() {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
        if (typeof app.close === 'function') await app.close();
        return { status: 'stopped', exitCode: 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true };
      },
    };
  };
}

test('runCandidateNodeTests marks missing unit tests as skipped and not ok', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'a6-no-unit-tests-'));
  try {
    const res = await runCandidateNodeTests({
      workspace,
      files: [{ path: 'src/app.mjs', content: 'export async function createApp() {}' }],
      sandbox: null,
    });
    assert.equal(res.skipped, true);
    assert.equal(res.status, 'skipped');
    assert.equal(res.ok, false, 'skipped unit tests must not be marked ok: true');
    assert.equal(res.passed, 0);
    assert.equal(res.failed, 0);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

test('runAgenticCoder records skipped unit tests honestly without marking tests.ok true', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'a6-coder-skipped-tests-'));
  const tracer = createPipelineTracer();
  const progressEvents = [];
  let turn = 0;
  const llm = {
    async chat() {
      turn += 1;
      const receipt = { role: 'coding', purpose: `t${turn}`, model: 'mock', finishReason: 'stop', inputTokens: 10, outputTokens: 10, usageKnown: true, durationMs: 1, error: null };
      if (turn === 1) {
        const appSource = 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<main>hi</main>" }; }, close(){} }; }\n';
        return {
          content: '',
          toolCalls: [
            {
              id: 'w1',
              name: 'write_file',
              arguments: { path: 'src/app.mjs', content: appSource },
              argumentsText: '{}',
              parseError: null,
            },
            {
              id: 'f1',
              name: 'finish',
              arguments: { summary: 'done without unit tests', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', appSource, 1) },
              argumentsText: '{}',
              parseError: null,
            },
          ],
          finishReason: 'tool_calls',
          receipt,
        };
      }
      return { content: '', toolCalls: [], finishReason: 'stop', receipt };
    },
  };
  try {
    const result = await runAgenticCoder({
      llm,
      requirements: 'Minimal page.',
      rootDir,
      useSandbox: false,
      startRuntime: createLocalMockRuntime(),
      maxTurns: 4,
      tracer,
      onProgress: ev => progressEvents.push(ev),
    });
    assert.equal(result.status, 'completed');
    const lastCheck = result.selfChecks.at(-1);
    assert.ok(lastCheck);
    assert.equal(lastCheck.tests.skipped, true);
    assert.equal(lastCheck.tests.status, 'skipped');
    assert.equal(lastCheck.tests.ok, false);
    const selfCheckProgress = progressEvents.find(e => e.phase === 'self_check');
    assert.equal(selfCheckProgress?.testsSkipped, true);
    assert.equal(selfCheckProgress?.testsStatus, 'skipped');
    const selfCheckLog = tracer.snapshot().coding.logs.find(l => l.category === 'self_check');
    assert.match(selfCheckLog?.message || '', /跳过|skipped/iu);
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});
