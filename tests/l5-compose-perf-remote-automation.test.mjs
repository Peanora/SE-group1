import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validateAndNormalizeComposeConfig } from '../lib/runtime/compose-policy.mjs';
import { startComposeRuntime } from '../lib/runtime/compose-runtime.mjs';
import { runPerfHarness } from '../lib/agentic/acceptance/perf-harness.mjs';
import { DEFAULT_RESPONSE_PROTOCOL_BYTES, MAX_RESPONSE_PROTOCOL_BYTES, startWebRuntime } from '../lib/runtime/web-runtime.mjs';
import { openAutomationHub } from '../lib/integrations/automation-hub.mjs';
import { handleGithubWebhook, TASKFLOW_BOT_MARKER } from '../lib/integrations/github-webhook.mjs';
import { publishCandidatePullRequest } from '../lib/integrations/github-publisher.mjs';
import { buildHardenedSshArgs, createSshWorkerTransport, verifyRemoteWorkerResult } from '../lib/runtime/remote-worker.mjs';

test('compose-policy blocks unsafe configs and replaces published ports with 127.0.0.1:0 (C10 / E07)', () => {
  const workspaceRoot = path.resolve(os.tmpdir(), 'tf-compose-ws');

  assert.throws(
    () => validateAndNormalizeComposeConfig({
      workspaceRoot,
      projectName: 'tf-test',
      rawConfig: { services: { app: { image: 'node:22', privileged: true } } },
    }),
    err => err.code === 'compose_policy_violation',
  );

  assert.throws(
    () => validateAndNormalizeComposeConfig({
      workspaceRoot,
      projectName: 'tf-test',
      rawConfig: { services: { app: { image: 'node:22', volumes: ['/var/run/docker.sock:/var/run/docker.sock'] } } },
    }),
    err => err.code === 'compose_policy_violation',
  );

  assert.throws(
    () => validateAndNormalizeComposeConfig({
      workspaceRoot,
      projectName: 'tf-test',
      rawConfig: { services: { app: { image: 'node:22', environment: { SECRET: '${HOST_SECRET}' } } } },
    }),
    err => err.code === 'compose_policy_violation',
  );

  const { normalized, exposedPorts } = validateAndNormalizeComposeConfig({
    workspaceRoot,
    projectName: 'tf-safe',
    rawConfig: {
      services: {
        api: { image: 'node:22-alpine', ports: ['8080:3000'], volumes: ['pgdata:/data'] },
        db: { image: 'postgres:16-alpine' },
      },
      volumes: { pgdata: {} },
    },
  });
  // Original host port 8080 is completely stripped and replaced with dynamic loopback port 127.0.0.1:0:3000.
  assert.deepEqual(normalized.services.api.ports, ['127.0.0.1:0:3000/tcp']);
  assert.deepEqual(exposedPorts.api, [3000]);
  assert.deepEqual(normalized.services.api.cap_drop, ['ALL']);
});

test('startComposeRuntime executes config check, up -d, port resolution, healthchecks, and idempotent down -v', async t => {
  const ws = await mkdtemp(path.join(os.tmpdir(), 'tf-compose-rt-'));
  t.after(() => rm(ws, { recursive: true, force: true }));
  const calls = [];
  let downCount = 0;

  const rt = await startComposeRuntime({
    workspace: ws,
    primaryService: 'api',
    healthchecks: [{ service: 'api', path: '/health' }],
    rawConfig: {
      services: {
        api: { image: 'node:22-alpine', ports: ['3000:3000'] },
        redis: { image: 'redis:7-alpine' },
      },
    },
    runCmd: async (exe, args) => {
      calls.push([exe, ...args]);
      if (args.includes('port')) return { exitCode: 0, stdout: '127.0.0.1:41234\n', stderr: '', terminationConfirmed: true };
      if (args.includes('down')) downCount += 1;
      return { exitCode: 0, stdout: 'ok\n', stderr: '', terminationConfirmed: true };
    },
    fetchImpl: async url => ({
      status: String(url).endsWith('/health') ? 200 : 201,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: { cancel: async () => {} },
      arrayBuffer: async () => Buffer.from('{"ok":true}'),
    }),
  });

  assert.equal(rt.url, 'http://127.0.0.1:41234');
  const res = await rt.request({ method: 'GET', path: '/items' });
  assert.equal(res.status, 201);
  await assert.rejects(rt.request({ method: 'GET', path: 'http://evil.invalid/' }), /相对路径/u);

  const stop1 = await rt.stop();
  const stop2 = await rt.stop();
  assert.equal(stop1.terminationConfirmed, true);
  assert.equal(stop2.terminationConfirmed, true);
  assert.equal(downCount, 1);
  assert.ok(calls.some(c => c.includes('config')));
  assert.ok(calls.some(c => c.includes('up')));
});

test('perf-harness computes percentiles, distinguishes platform budget rejections, and detects baseline regressions (C12 / E08)', async () => {
  // Check web-runtime maxResponseProtocolBytes budget bounds.
  assert.equal(DEFAULT_RESPONSE_PROTOCOL_BYTES, 4 * 1024 * 1024);
  assert.equal(MAX_RESPONSE_PROTOCOL_BYTES, 256 * 1024 * 1024);
  await assert.rejects(
    startWebRuntime({ workspace: os.tmpdir(), executable: process.execPath, maxResponseProtocolBytes: MAX_RESPONSE_PROTOCOL_BYTES + 1 }),
    { code: 'invalid_budget' },
  );

  // 1. Deterministic fast baseline pass.
  let clock = 0;
  const fakeNow = () => (clock += 10);
  const fastRuntime = {
    async request() {
      return { status: 200, body: Buffer.from('ok'), timing: { serviceMs: 10, queueWaitMs: 0 } };
    },
  };
  const base = await runPerfHarness({
    runtime: fastRuntime,
    requests: 10,
    concurrency: 2,
    warmup: 2,
    candidateCommitSha: 'a'.repeat(40),
    thresholds: { maxP95Ms: 50, maxErrorRate: 0 },
    now: fakeNow,
  });
  assert.equal(base.status, 'pass');
  assert.equal(base.succeeded, 10);

  // 2. Regression against baseline.
  let slowClock = 0;
  const slowNow = () => (slowClock += 40);
  const reg = await runPerfHarness({
    runtime: fastRuntime,
    requests: 10,
    concurrency: 2,
    warmup: 2,
    candidateCommitSha: 'b'.repeat(40),
    baseline: base,
    thresholds: { maxRegressionPct: 25 },
    now: slowNow,
  });
  assert.equal(reg.status, 'regression');
  assert.ok(reg.bottlenecks.some(b => b.attribution === 'baseline_regression'));

  // 3. E08: platform output_limit rejection returns inconclusive (never false pass).
  const budgetRuntime = {
    async request() {
      throw Object.assign(new Error('output limit'), { code: 'output_limit' });
    },
  };
  const inc = await runPerfHarness({ runtime: budgetRuntime, requests: 6, concurrency: 2, warmup: 0 });
  assert.equal(inc.status, 'inconclusive');
  assert.equal(inc.runtimeRejected, 6);

  // 4. E08: zero succeeded requests must never pass.
  const failingRuntime = {
    async request() {
      return { status: 500, body: Buffer.from('err') };
    },
  };
  const failRes = await runPerfHarness({ runtime: failingRuntime, requests: 6, concurrency: 1, warmup: 0 });
  assert.equal(failRes.status, 'failed');
});

test('automation-hub, github-webhook, and github-publisher enforce HMAC, transactional dedup, kill-switch, loop guard, and PR auth (C12 / E05)', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf-auto-'));
  const hub = openAutomationHub(path.join(root, 'automation.sqlite'));
  t.after(async () => {
    hub.close();
    await rm(root, { recursive: true, force: true });
  });

  hub.setPolicy('p1', { enabled: true, dailyTokenBudget: 45_000, maxRunsPerDay: 5, maxConcurrentRuns: 3, allowPrPublish: false });

  const secret = 'webhook-secret-123';
  const payload = JSON.stringify({
    action: 'labeled',
    repository: { full_name: 'org/repo' },
    sender: { login: 'alice' },
    issue: { number: 7, title: 'Fix bug', body: 'Details', labels: [{ name: 'taskflow-auto' }] },
  });
  const rawBody = Buffer.from(payload, 'utf8');
  const validSig = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;

  // Wrong signature rejected BEFORE parsing.
  assert.throws(
    () => handleGithubWebhook({
      rawBody,
      headers: { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64), 'x-github-delivery': 'd-1', 'x-github-event': 'issues' },
      secret,
      projectId: 'p1',
      allowedRepos: ['org/repo'],
      automationHub: hub,
    }),
    /签名校验失败/u,
  );

  // First valid delivery admitted.
  const first = handleGithubWebhook({
    rawBody,
    headers: { 'x-hub-signature-256': validSig, 'x-github-delivery': 'd-1', 'x-github-event': 'issues' },
    secret,
    projectId: 'p1',
    allowedRepos: ['org/repo'],
    automationHub: hub,
  });
  assert.equal(first.accepted, true);

  // Duplicate delivery ID must NOT double-reserve budget (E05).
  const dup = handleGithubWebhook({
    rawBody,
    headers: { 'x-hub-signature-256': validSig, 'x-github-delivery': 'd-1', 'x-github-event': 'issues' },
    secret,
    projectId: 'p1',
    allowedRepos: ['org/repo'],
    automationHub: hub,
  });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.accepted, false);

  // Second distinct event still fits inside 45,000 budget (proves duplicate didn't consume 20,000 twice).
  const second = hub.admitIntent({ projectId: 'p1', source: 'manual', eventId: 'm-2', estimatedTokens: 20_000 });
  assert.equal(second.admitted, true);
  // Third exceeds remaining 5,000 budget.
  const third = hub.admitIntent({ projectId: 'p1', source: 'manual', eventId: 'm-3', estimatedTokens: 20_000 });
  assert.equal(third.admitted, false);
  assert.equal(third.reason, 'token_budget_exhausted');

  // Self-trigger loop guard ignores Taskflow bot marker.
  const botBody = Buffer.from(JSON.stringify({
    repository: { full_name: 'org/repo' },
    sender: { login: 'alice' },
    comment: { body: `Updated status ${TASKFLOW_BOT_MARKER}` },
  }));
  const botSig = `sha256=${createHmac('sha256', secret).update(botBody).digest('hex')}`;
  const ignored = handleGithubWebhook({
    rawBody: botBody,
    headers: { 'x-hub-signature-256': botSig, 'x-github-delivery': 'd-bot', 'x-github-event': 'issue_comment' },
    secret,
    projectId: 'p1',
    allowedRepos: ['org/repo'],
    automationHub: hub,
  });
  assert.equal(ignored.reason, 'self_triggered_ignored');

  // Unknown usage settles without zeroing actualTokens.
  const settled = hub.settleIntent(first.intent.id, { status: 'completed', actualTokens: null });
  assert.equal(settled.actualTokens, null);
  assert.equal(settled.usageKnown, false);

  // Kill-switch cancels active intents and blocks new ones.
  const ks = hub.setKillSwitch('p1', true);
  assert.ok(ks.cancelledIds.includes(second.intent.id));
  assert.equal(hub.admitIntent({ projectId: 'p1', source: 'manual', eventId: 'm-4', estimatedTokens: 100 }).reason, 'kill_switch_active');

  // PR publisher refuses when allowPrPublish is false even if enabled is true.
  await assert.rejects(
    publishCandidatePullRequest({
      repoPath: root,
      policy: hub.getPolicy('p1'),
      branchName: 'taskflow/r1',
      title: 'Candidate',
    }),
    /未单独授权 PR 发布/u,
  );
});

test('remote SSH worker enforces hardened SSH flags, rejects out-of-scope/stale results, and requires host verification (C12 / E3)', async () => {
  const knownHosts = path.resolve(os.tmpdir(), 'known_hosts');
  const args = buildHardenedSshArgs({ host: 'devbox.internal', user: 'builder', knownHostsFile: knownHosts }, 'exec');
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  assert.ok(args.includes('ForwardAgent=no'));
  assert.ok(args.includes('ClearAllForwardings=yes'));
  assert.equal(args[args.length - 2], 'taskflow-remote-worker');

  const baseSha = '1'.repeat(40);
  const candSha = '2'.repeat(40);

  assert.throws(
    () => verifyRemoteWorkerResult({
      expectedJobId: 'j1',
      expectedBaseCommitSha: baseSha,
      allowedWritePaths: ['src/app.js'],
      result: { jobId: 'j1', baseCommitSha: baseSha, candidateCommitSha: candSha, changedFiles: ['etc/evil.js'] },
    }),
    err => err.code === 'remote_out_of_scope',
  );

  const transport = createSshWorkerTransport({
    host: 'devbox.internal',
    user: 'builder',
    knownHostsFile: knownHosts,
    runCmd: async (_exe, sshArgs, opts) => {
      const sub = sshArgs[sshArgs.length - 1];
      const payload = JSON.parse(opts.input);
      if (sub === 'exec') return { exitCode: 0, stdout: JSON.stringify({ accepted: true, state: 'running' }), stderr: '' };
      if (sub === 'collect') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            jobId: payload.jobId,
            baseCommitSha: baseSha,
            candidateCommitSha: candSha,
            changedFiles: [{ path: 'src/app.js', bytes: 120 }],
          }),
          stderr: '',
        };
      }
      if (sub === 'cancel') return { exitCode: 0, stdout: JSON.stringify({ terminationConfirmed: false }), stderr: '' };
      return { exitCode: 0, stdout: '{}', stderr: '' };
    },
  });

  const sub = await transport.submit({ jobId: 'j-100', baseCommitSha: baseSha, allowedWritePaths: ['src/app.js'], taskPrompt: 'fix' });
  assert.equal(sub.accepted, true);
  const cancelRes = await transport.cancel('j-100');
  assert.equal(cancelRes.status, 'termination_unconfirmed');
  const collected = await transport.collect('j-100');
  assert.equal(collected.independentHostVerificationRequired, true);
  assert.equal(collected.releaseEligible, false);
});
