import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runDeclarativeBrowserProbe } from '../lib/agentic/coder/browser-probe.mjs';
import { observeSessionReads } from '../lib/agentic/session-observer.mjs';

test('a protected read crossing logout cannot silently turn into 401, anonymous probes and rejected logins remain valid', () => {
  const errors = [];
  const listeners = {};
  observeSessionReads({ on: (name, fn) => { listeners[name] = fn; } }, 'http://localhost', errors);
  const request = (method, pathname) => {
    const req = { url: () => 'http://localhost' + pathname, method: () => method, resourceType: () => 'fetch' };
    listeners.request(req);
    return status => listeners.response({ request: () => req, status: () => status, url: req.url });
  };
  request('GET', '/api/auth/me')(401);
  request('POST', '/api/auth/login')(401);
  request('POST', '/api/auth/login')(200);
  request('GET', '/api/items')(200);
  const late = request('GET', '/api/items?filter=example');
  request('POST', '/api/auth/logout')(200);
  request('GET', '/api/auth/session')(401);
  request('POST', '/api/auth/login')(200);
  assert.deepEqual(errors, []);
  late(401);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /401.*\/api\/items/u);
  assert.doesNotMatch(errors[0], /example/u);
});

function demo() {
  return `<input data-testid="input"><button data-testid="first">Send</button>
    <div role="alert" data-testid="error" hidden></div>
    <script>
      document.querySelector("button").onclick = async () => {
        await fetch("/api/auth/login?hidden-query", { method: "POST" });
        const alert = document.querySelector("[role=alert]");
        alert.textContent = "missingSessionHandler is not defined " + document.querySelector("input").value;
        alert.hidden = false;
      };
    </script>`;
}

async function serve() {
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(demo());
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/items' && req.method === 'GET' && mode === 'unauthorized') res.statusCode = 401;
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: 'http://127.0.0.1:' + server.address().port,
    stop: async () => {
      await new Promise(resolve => server.close(resolve));
      return { terminationConfirmed: true };
    } };
}

test('a failed probe reports the real UI error and sanitized HTTP status without form values', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'probe-feedback-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const report = await runDeclarativeBrowserProbe({
    workspace, startRuntime: () => serve(),
    steps: [
      { action: 'fill', testId: 'input', value: 'sensitive-entered-value' },
      { action: 'click', testId: 'first' },
      { action: 'waitFor', testId: 'error' },
      { action: 'assertHidden', testId: 'error' },
    ],
  });
  assert.equal(report.ok, false);
  assert.match(report.error, /missingSessionHandler is not defined/u);
  assert.match(report.error, /POST \/api\/auth\/login 200/u);
  assert.doesNotMatch(JSON.stringify(report), /sensitive-entered-value|hidden-query/u);
});

test('failed probes give unresolved function call sites without treating browser APIs as missing', async () => {
  const { missingBrowserCalls } = await import('../lib/agentic/coder/probe-diagnostics.mjs');
  const findings = await missingBrowserCalls([
    { path: 'public/app.js', content: 'async function runAuthTask() {}\ntry { await serializeAuth(); } catch (e) { alert(e); }\nawait fetch("/");\nsetSessionIdentity();' },
    { path: 'src/app.mjs', content: 'serverOnly();' },
  ]);
  assert.deepEqual(findings, ['public/app.js:2 serializeAuth', 'public/app.js:4 setSessionIdentity']);
});

test('a late Edge response after probe success cannot crash the controller or mutate the published trace', async () => {
  const { observeProbeResponses } = await import('../lib/agentic/coder/probe-diagnostics.mjs');
  const events = new Map();
  const report = {};
  const page = {
    on(name, handler) { events.set(name, handler); },
    off(name, handler) { if (handler === events.get(name)) events.delete(name); },
  };
  const stop = observeProbeResponses(page, 'http://localhost', report);
  const queued = events.get('response');
  const response = { url: () => 'http://localhost/api/stats?value=secret',
    request: () => ({ resourceType: () => 'fetch', method: () => 'GET' }), status: () => 200 };
  queued(response);
  assert.deepEqual(report.responses, ['GET /api/stats 200']);
  delete report.responses;
  assert.doesNotThrow(() => queued(response));
  stop();
  assert.equal(events.size, 0);
  assert.doesNotThrow(() => queued(response));
  assert.deepEqual(report, {});
});

test('failed browser cases identify the last interaction before the assertion, without form values', async () => {
  const { annotateBrowserFailure } = await import('../lib/agentic/acceptance/playwright-native.mjs');
  const failure = { message: 'wrong role', stack: 'Error: wrong\n  at tests\\browser.test.mjs:7:10' };
  const code = ['test("one", async ({page}) => {', '  await page.fill("input", "private");', '  await page.click("login");', '  await page.reload();',
    '  // identity must survive', '', '  await expect(current).toHaveText("private");', '});'].join('\n');
  annotateBrowserFailure(failure, code.split('\n'));
  assert.match(failure.message, /reload.+4.*7/u);
  assert.doesNotMatch(failure.message, /private/u);
});
