import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TEST_RUNNER_SOURCE } from '../lib/agentic/acceptance/harness-source.mjs';
import { runProcess } from '../lib/runtime/managed-process.mjs';

const load = () => import('../lib/agentic/acceptance/lifecycle.mjs');

test('script windows account for actual independent cases, preserve caller deadlines and remain bounded', async () => {
  const { suiteWindow } = await load();
  assert.equal(suiteWindow({ http: 1 }), 150000);
  assert.ok(suiteWindow({ http: 44 }) >= 300000);
  assert.ok(suiteWindow({ http: 44, browser: 10 }) > suiteWindow({ http: 44 }));
  assert.ok(suiteWindow({ browser: 10, http: 0 }) >= 150000);
  assert.ok(suiteWindow({ browser: 50000, http: 50000 }) <= 900000);
  assert.equal(suiteWindow({ http: 44, browser: 10, timeoutMs: 2200 }), 2200);
});

test('wait for the browser child close event even if force-close rejects or outlives it, never infer shutdown from kill', async () => {
  const { browserShutdown } = await load();
  const child = Object.assign(new EventEmitter(), { pid: 81, exitCode: null, signalCode: null });
  let kills = 0;
  const server = {
    process: () => child,
    close: async () => new Promise(() => {}),
    async kill() { kills++; setTimeout(() => child.emit('close'), 12); throw new Error('channel disconnected'); },
  };
  const close = browserShutdown(server, { gracefulMs: 10, forceMs: 120 });
  const result = await Promise.all([close(), close()]);
  assert.ok(result.every(r => r.terminationConfirmed && r.pid === 81));
  assert.equal(kills, 1);
  const orphan = browserShutdown({ ...server, kill: async () => {} }, { gracefulMs: 5, forceMs: 18 });
  assert.equal((await orphan()).terminationConfirmed, false);
  const slow = browserShutdown({ ...server, close: async () => { child.emit('close'); await delay(20); } }, { gracefulMs: 5 });
  assert.ok((await slow()).terminationConfirmed);
  assert.equal(kills, 1);
});

test('a timed-out HTTP runner records completed cases and the interrupted case without granting a pass', async t => {
  const { incompleteHttpRun } = await load();
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'taskflow-progress-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, 'runner.cjs'), TEST_RUNNER_SOURCE);
  await writeFile(path.join(cwd, 'http.test.mjs'), [
    'import { test } from "node:test";',
    'test("read", () => {});',
    'test("slow", async () => new Promise(resolve => setTimeout(resolve, 20000)));',
  ].join('\n'));
  const run = await runProcess(process.execPath, ['runner.cjs', 'http.test.mjs'], {
    cwd, timeoutMs: 1100, env: { ...process.env, TASKFLOW_PROGRESS: '1' },
  });
  assert.equal(run.stopReason, 'timeout');
  const report = await incompleteHttpRun(cwd, 'HTTP deadline elapsed');
  assert.equal(report.ok, false);
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 1);
  assert.equal(report.cases[0].name, 'read');
  assert.match(report.failures.at(-1).message, /deadline.*slow/u);
});
