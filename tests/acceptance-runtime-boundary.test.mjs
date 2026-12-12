import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAcceptanceSuiteOnWorkspace } from '../lib/agentic/acceptance/runner.mjs';
import { compileChecks, freezeScenarios } from '../lib/agentic/acceptance/scenarios.mjs';
import { diagnoseSuiteEnvironment } from '../lib/agentic/acceptance/triage.mjs';
import { applyProjectFiles } from '../lib/runtime/project-files.mjs';
import { installWebShell } from '../lib/runtime/web-delivery.mjs';
import { filterWebResponseHeaders } from '../lib/runtime/web-protocol.mjs';

const source = [
  'export function createApp() { return { handle(req) {',
  '  if (req.path === "/api/login" && req.method === "POST") return { status: 200,',
  '    headers: { "set-cookie": "app_session=example; HttpOnly; Path=/" }, body: "{}" };',
  '  const valid = req.path === "/api/me?check=yes" && req.headers.cookie === "app_session=example";',
  '  return { status: valid ? 200 : 401, body: JSON.stringify({ valid }) };',
  '} }; }',
].join('\n');

const httpTestCode = compileChecks(freezeScenarios([{
  id: 'TC-001', layer: 'api', reqIds: ['REQ-001'], checks: [
    { path: '/api/login', method: 'POST', body: { username: 'test' }, login: 'user', status: 200,
      cookie: { name: 'app_session', httpOnly: true, path: '/' } },
    { path: '/api/me?check=yes', as: 'user', restart: true, status: 200, equals: { valid: true } },
  ],
}]));

async function execute(t, startRuntime, script = httpTestCode) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'tf-bridge-'));
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 5 }));
  await installWebShell({ workspace });
  await applyProjectFiles({ workspace, files: [
    { path: 'src/app.mjs', content: source },
    { path: 'public/index.html', content: '<!doctype html><title>Test</title><main>Test</main>' },
  ] });
  return runAcceptanceSuiteOnWorkspace({ workspace, httpTestCode: script, browserTestCode: '', startRuntime, runBrowser: false });
}

function fixture({ cookie = 'app_session=example; HttpOnly; Path=/', fail = false } = {}) {
  const received = [];
  const startRuntime = async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'set-cookie': 'tf_preview_' + cookie });
      res.end('{}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
      url: 'http://127.0.0.1:' + server.address().port,
      async request(req) {
        received.push(req);
        if (fail) throw Object.assign(new Error('private runtime details'), { code: 'request_timeout' });
        const headers = req.path === '/api/login' ? filterWebResponseHeaders({ 'set-cookie': cookie }) : {};
        return { status: 200, headers, body: Buffer.from(JSON.stringify({ valid: req.headers.cookie === 'app_session=example' })) };
      },
      async stop() {
        await new Promise(resolve => server.close(resolve));
        return { status: 'stopped', exitCode: 0, sourceUnchanged: true, terminationConfirmed: true };
      },
    };
  };
  return { startRuntime, received };
}

test('API tests verify the application cookie across restarts without using the browser namespace', async t => {
  const { startRuntime, received } = fixture();
  const run = await execute(t, startRuntime);
  assert.equal(run.ok, true, JSON.stringify(run.http.failures));
  assert.deepEqual(received.map(req => req.path), ['/api/login', '/api/me?check=yes']);
  assert.deepEqual(JSON.parse(received[0].body), { username: 'test' });
  assert.equal(received[1].headers.cookie, 'app_session=example');
  assert.ok(received.every(req => !Object.hasOwn(req.headers, 'x-taskflow-token')));
});

test('the API still rejects a wrong logical name and an incorrect path', async t => {
  for (const cookie of ['app_other=example; HttpOnly; Path=/', 'app_session=example; HttpOnly; Path=/admin']) {
    const { startRuntime, received } = fixture({ cookie });
    const run = await execute(t, startRuntime);
    assert.equal(run.ok, false);
    assert.match(run.http.failures[0].message, /Missing cookie or required attributes for app_session/u);
    assert.equal(received.length, 1);
  }
});

test('runtime and transport faults cannot become an application status or authorize implementation repair', async t => {
  const { startRuntime } = fixture({ fail: true });
  const run = await execute(t, startRuntime);
  assert.equal(run.ok, false);
  assert.match(run.http.failures[0].message, /runtime request failed \(request_timeout\)/u);
  assert.doesNotMatch(run.http.failures[0].message, /private runtime details/u);
  assert.equal(diagnoseSuiteEnvironment(run.http).classification, 'environment_fault');
});

test('independent calls keep their concurrency and do not cross the lifecycle lock', async t => {
  const script = compileChecks(freezeScenarios([{
    id: 'TC-002', layer: 'api', reqIds: ['REQ-002'], checks: [
      { path: '/api/approve', method: 'POST', status: 200, concurrent: { status: 409 } },
    ],
  }]));
  const { startRuntime } = fixture();
  let calls = 0;
  let release;
  const second = new Promise(resolve => { release = resolve; });
  const run = await execute(t, async () => ({
    ...await startRuntime(),
    async request() {
      const index = ++calls;
      if (index === 2) release();
      await Promise.race([second, new Promise(resolve => setTimeout(resolve, 1000).unref())]);
      assert.equal(calls, 2, 'concurrent request was serialized');
      return { status: index === 1 ? 200 : 409, headers: {}, body: Buffer.from('{}') };
    },
  }), script);
  assert.equal(run.ok, true, JSON.stringify(run.http.failures));
  assert.equal(calls, 2);
});

test('real runtime keeps app_session after a new preview namespace is allocated', {
  skip: process.env.TASKFLOW_TEST_REAL_SANDBOX !== '1', timeout: 60000,
}, async t => {
  const run = await execute(t);
  assert.equal(run.ok, true, JSON.stringify(run.http.failures));
  assert.equal(run.http.passed, 1);
  assert.equal(run.terminationConfirmed, true);
  assert.equal(run.sourceUnchanged, true);
});
