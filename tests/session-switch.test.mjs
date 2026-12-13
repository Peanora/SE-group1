import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runDeclarativeBrowserProbe } from '../lib/agentic/coder/browser-probe.mjs';
import { sessionEvidence } from '../lib/agentic/coder/session-probe.mjs';
import { observeSessionReads } from '../lib/agentic/session-observer.mjs';

const context = {
  browserSmoke: true,
  requirements: '多角色登录，预置两类演示账号。可保存项目并切换账号。',
  spec: { apiRoutes: ['POST /api/auth/login', 'POST /api/auth/logout', 'POST /api/items'] },
};

test('an authenticated multi-role mutation needs a successful switch on this source revision', () => {
  assert.equal(sessionEvidence({ ...context, requirements: '公开留言' }, 'a'), null);
  assert.equal(sessionEvidence({ ...context, spec: { apiRoutes: [] } }, 'a'), null);
  assert.equal(sessionEvidence({ ...context, browserSmoke: false }, 'a'), null);
  assert.match(sessionEvidence(context, 'a').error, /saveAndLogout/u);
  const ctx = { ...context, switchCheck: { sourceHash: 'a', ok: true, delayedReads: 3 } };
  assert.equal(sessionEvidence(ctx, 'a').delayedReads, 3);
  assert.equal(sessionEvidence(ctx, 'b').ok, false);
});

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

const steps = [
  { action: 'click', testId: 'first' }, { action: 'assertText', testId: 'identity', value: 'owner' },
  { action: 'saveAndLogout', testId: 'save', logoutTestId: 'logout' },
  { action: 'click', testId: 'second' }, { action: 'assertText', testId: 'identity', value: 'reader' },
  { action: 'assertHidden', testId: 'save' },
];

function demo(initial) {
  if (initial === 'empty-select') return `<!doctype html><meta charset="utf-8">
    <form novalidate onsubmit="this.reportValidity();return false">
      <select data-testid="asset-select" required><option value="">请选择</option></select>
      <button data-testid="save">保存</button>
    </form><button data-testid="logout">退出</button>`;
  if (initial === 'invalid-save') return `<!doctype html><meta charset="utf-8">
    <form><input required data-testid="asset-name">
      <input type="number" min="1" value="0" data-testid="quantity">
      <button data-testid="save">保存</button>
    </form><button data-testid="logout">退出</button>`;
  if (initial.startsWith('hint-')) return `<!doctype html><meta charset="utf-8">
    <p hidden>owner / wrong-01</p>
    <p>演示账号：reader / inactive-02</p>
    <p>演示账号：owner / ${initial === 'hint-bad' ? 'outdated-03' : 'valid-04'}</p>
    <form onsubmit="login();return false">
      <input name="username" data-testid="user"><input type="password" data-testid="pw">
      <button data-testid="first">登录</button>
    </form><span data-testid="identity"></span>
    <script>async function login(){
      const result=await fetch('/api/login',{method:'POST'});
      if(!result.ok) return;
      document.querySelector('span').textContent='owner';
    }</script>`;
  if (initial === 'caught') return `<!doctype html><input data-testid="input">
  <button data-testid="first" onclick="login()">Log in</button><div role="alert" data-testid="error" hidden></div>
  <script>
  async function login(){
    await fetch('/api/auth/login?token=hidden-query',{method:'POST'}).then(r=>r.text());
    try { missingSessionHandler(); } catch (error) {
      const box=document.querySelector('[role="alert"]');
      box.textContent=error.message+' '+document.querySelector('input').value;
      box.hidden=false;
    }
  }
  </script>`;
  return `<!doctype html><meta charset="utf-8">
    ${initial.startsWith('logout-') ? '<input data-testid="user" name="username">' : ''}
    <button data-testid="first" onclick="login('owner')">Owner</button>
    <button data-testid="second" onclick="login('reader')" hidden>Reader</button>
    <span data-testid="identity"></span><div role="status" data-testid="message"></div>
    <button data-testid="save" onclick="save()" hidden>Save</button>
    ${initial.startsWith('filter-') ? '<select data-testid="filter-status" onchange="applyFilter()"><option value="">All</option><option value="closed">Closed</option></select>' : ''}
    <button data-testid="logout" onclick="logout()" hidden>Logout</button>
    <script>
    const get=id=>document.querySelector('[data-testid="'+id+'"]');
    const post=path=>fetch('/api/'+path,{method:'POST'}).then(r=>r.text());
    let version=0;
    let reader;
    async function applyFilter() {
      reader=new AbortController();
      try { await fetch('/api/items',{signal:reader.signal}).then(r=>r.text()); }
      catch(e){ if (${initial === 'filter-abort'} || !reader.signal.aborted) throw e; }
    }
    if (${['cold-stale', 'cold-safe'].includes(initial)}) {
      const observed=version;
      fetch('/api/auth/session').then(r=>r.json()).then(() => {
        if (${initial === 'cold-safe'} && observed !== version) return;
        get('identity').textContent='';
      });
    }
    if (${initial === 'restored-user'} && sessionStorage.getItem('signed-in')) get('identity').textContent=sessionStorage.getItem('signed-in');
    async function login(id) {
      if(get('user')) get('user').hidden=true;
      sessionStorage.setItem('signed-in', id);
      await post('auth/login'); version++;
      get('identity').textContent=id; get('message').textContent='';
      if (${initial === 'failed-load'} && id === 'reader') {
        await fetch('/api/items').then(r=>r.text());
        get('message').textContent='登录失败';
      }
      get('save').hidden=id!=='owner'; get('logout').hidden=false;
    }
    async function save() {
      const started=version;
      if (${initial === 'busy-save'}) get('save').disabled=true;
      await post('items');
      await fetch('/api/items').then(r=>r.text());
      if (${['fixed', 'logout-reset', 'logout-safe', 'restored-user', 'failed-load', 'cold-stale', 'cold-safe', 'busy-save', 'filter-abort', 'filter-leak', 'filter-safe'].includes(initial)} && started!==version) return;
      get('message').textContent='条目已保存';
    }
    async function logout() {
      version++;
      reader?.abort();
      if (${['filter-abort', 'filter-safe'].includes(initial)}) get('filter-status').value='';
      if(get('user')) { get('user').value=''; get('user').hidden=false; }
      await post('auth/logout');
      if(${initial === 'logout-reset'}) get('user').value='';
      get('identity').textContent=''; get('message').textContent='';
      get('save').hidden=true; get('second').hidden=false;
    }
    </script>`;
}

async function serve(mode) {
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(demo(mode));
    }
    res.setHeader('content-type', 'application/json');
    if (mode === 'hint-denied' && req.url === '/api/login') res.statusCode = 401;
    if (req.url === '/api/auth/session') res.statusCode = 401;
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

test('Edge slow reads expose a stale completion banner or a swallowed HTTP error after an account switch', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'session-switch-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  for (const mode of ['stale', 'unauthorized', 'fixed']) {
    const report = await runDeclarativeBrowserProbe({ workspace, startRuntime: () => serve(mode), steps });
    assert.equal(report.sessionSwitch.delayedReads, 1, JSON.stringify(report));
    assert.equal(report.ok, mode === 'fixed', JSON.stringify(report));
    if (mode === 'stale') assert.match(report.error, /条目已保存/u);
    if (mode === 'unauthorized') assert.match(report.error, /401/u);
    if (mode === 'fixed') assert.equal(report.sessionSwitch.ok, true);
  }
});

test('a failed probe reports the real UI error and sanitized HTTP status without form values', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'probe-feedback-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const report = await runDeclarativeBrowserProbe({
    workspace, startRuntime: () => serve('caught'),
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

test('delayed initial anonymous response cannot clear a fresh login', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'session-start-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  for (const mode of ['cold-stale', 'cold-safe']) {
    const report = await runDeclarativeBrowserProbe({ workspace, startRuntime: () => serve(mode), steps });
    assert.equal(report.ok, mode === 'cold-safe', JSON.stringify(report));
    if (mode === 'cold-stale') assert.match(report.error, /initial session/iu);
    else assert.ok(report.sessionSwitch.initialDelayMs > 0);
  }
});

test('account round trip exercises pending filters and detects a permanently busy save button on return', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'session-return-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  for (const mode of ['filter-leak', 'busy-save', 'filter-abort', 'filter-safe']) {
    const report = await runDeclarativeBrowserProbe({ workspace, startRuntime: () => serve(mode), steps });
    assert.equal(report.ok, mode === 'filter-safe', JSON.stringify(report));
    if (mode === 'filter-leak') assert.match(report.error, /filter.*account/iu);
    if (mode === 'busy-save') assert.match(report.error, /disabled.*return/iu);
    if (mode === 'filter-abort') assert.match(report.error, /abort/iu);
    if (mode === 'filter-safe') {
      assert.equal(report.sessionSwitch.roundTrip, true);
      assert.equal(report.sessionSwitch.changedFilter, true);
      assert.ok(report.sessionSwitch.returnDelayedReads > 0);
      assert.equal(report.steps.length, steps.length);
    }
  }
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

test('successful browser login must agree with an explicit visible demo credential pair without recording values', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'probe-hints-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  for (const mode of ['hint-bad', 'hint-good']) {
    const report = await runDeclarativeBrowserProbe({
      workspace, startRuntime: () => serve(mode),
      steps: [
        { action: 'fill', testId: 'user', value: 'owner' },
        { action: 'fill', testId: 'pw', value: 'valid-04' },
        { action: 'click', testId: 'first' },
        { action: 'assertText', testId: 'identity', value: 'owner' },
      ],
    });
    assert.equal(report.ok, mode === 'hint-good', JSON.stringify(report));
    if (mode === 'hint-bad') assert.match(report.error, /demo login hint/u);
    assert.doesNotMatch(JSON.stringify(report), /outdated-03|wrong-01|valid-04|inactive-02/u);
  }
});

test('saving a native invalid form identifies the controls and the constraints without recording values', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'probe-constraints-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const report = await runDeclarativeBrowserProbe({
    workspace, startRuntime: () => serve('invalid-save'),
    steps: [{ action: 'saveAndLogout', testId: 'save', logoutTestId: 'logout' }],
  });
  assert.equal(report.ok, false);
  assert.match(report.error, /asset-name.+required.+quantity.+min=1/u);
});

test('a signed-in identity alone cannot hide a failed data load after a switch', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'probe-load-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const report = await runDeclarativeBrowserProbe({ workspace, startRuntime: () => serve('failed-load'), steps });
  assert.equal(report.ok, false);
  assert.match(report.error, /登录失败/u);
});

test('a requirement for persistent sessions checks identity on a genuine reload after switching back', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'probe-reload-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  for (const mode of ['fixed', 'restored-user']) {
    const report = await runDeclarativeBrowserProbe({ workspace, startRuntime: () => serve(mode), steps, verifyReload: true });
    assert.equal(report.ok, mode === 'restored-user', JSON.stringify(report));
    if (mode === 'fixed') assert.match(report.error, /reload.+identity/iu);
    else assert.equal(report.sessionSwitch.reload, true);
  }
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

test('empty required select on a custom validated form explains fresh data dependencies', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'empty-select-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const report = await runDeclarativeBrowserProbe({
    workspace, startRuntime: () => serve('empty-select'),
    steps: [{ action: 'saveAndLogout', testId: 'save', logoutTestId: 'logout' }],
  });
  assert.equal(report.ok, false);
  assert.match(report.error, /asset-select.*no selectable records.*fresh database/iu);
});

test('a failed login with a mismatch points to the visible demo hint without storing values', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'bad-demo-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const report = await runDeclarativeBrowserProbe({
    workspace, startRuntime: () => serve('hint-denied'),
    steps: [
      { action: 'fill', testId: 'user', value: 'owner' }, { action: 'fill', testId: 'pw', value: 'mistaken-99' },
      { action: 'click', testId: 'first' }, { action: 'assertText', testId: 'identity', value: 'owner' },
    ],
  });
  assert.equal(report.ok, false);
  assert.match(report.error, /visible demo hint.*seed/iu);
  assert.doesNotMatch(JSON.stringify(report), /valid-04|mistaken-99/u);
});

test('a logout reply must not erase an already editable username during a quick switch', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'late-logout-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  for (const mode of ['logout-reset', 'logout-safe']) {
    const report = await runDeclarativeBrowserProbe({
      workspace, startRuntime: () => serve(mode),
      steps: [{ action: 'fill', testId: 'user', value: 'owner' }, ...steps],
    });
    assert.equal(report.ok, mode === 'logout-safe', JSON.stringify(report));
    if (!report.ok) assert.match(report.error, /logout.*cleared.*input/iu);
    assert.equal(report.sessionSwitch.editableDuringLogout, true);
  }
});

async function serveSessionGap(mode) {
  let signedIn = false;
  // Only the old account's delayed GET can reach this route without a session.
  const page = demo('filter-safe')
    .replace("get('identity').textContent=id;", "get('filter-status').disabled=true; setTimeout(()=>{get('filter-status').disabled=false},200);get('identity').textContent=id;")
    .replaceAll("await fetch('/api/items').then(r=>r.text());", mode === 'save' ? "await fetch('/api/items').then(r=>r.text());" : '')
    .replace('reader?.abort();', mode === 'filter' ? '' : 'reader?.abort();');
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(page);
    }
    if (req.url === '/api/auth/login') signedIn = true;
    if (req.url === '/api/auth/logout') signedIn = false;
    if (req.url === '/api/items' && req.method === 'GET' && !signedIn) res.statusCode = 401;
    res.setHeader('content-type', 'application/json');
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: 'http://127.0.0.1:' + server.address().port,
    stop: async () => { await new Promise(resolve => server.close(resolve)); return { terminationConfirmed: true }; } };
}

test('session gap catches unauthorized reads when the next successful login would mask the problem', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'session-gap-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  for (const mode of ['save', 'filter', 'safe']) {
    let launches = 0;
    const report = await runDeclarativeBrowserProbe({
      workspace, startRuntime: () => { launches++; return serveSessionGap(mode); }, steps,
    });
    assert.equal(report.ok, mode === 'safe', JSON.stringify(report));
    assert.equal(launches, 2);
    assert.equal(report.sessionSwitch.windows.overlap.ok, true);
    assert.equal(report.sessionSwitch.windows.gap.ok, mode === 'safe');
    assert.equal(report.sessionSwitch.windows.overlap.changedFilter, true);
    if (mode === 'save') {
      assert.equal(report.sessionSwitch.windows.gap.delayedReads, 1);
      assert.equal(report.sessionSwitch.windows.gap.roundTrip, undefined, 'a failed first switch must stop before the return journey');
    } else {
      assert.equal(report.sessionSwitch.windows.gap.changedFilter, true, JSON.stringify(report));
      assert.equal(report.sessionSwitch.windows.gap.returnDelayedReads, 1);
    }
    if (mode !== 'safe') assert.match(report.error, /401/u);
  }
});

test('a source edit replays both real account windows and blocks a regression without reusing the previous verdict', async t => {
  const { dispatchCoderToolCall, replaySavedSwitch } = await import('../lib/agentic/coder/tool-handlers.mjs');
  const { computeSourceHash } = await import('../lib/agentic/coder/workspace.mjs');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const workspace = await mkdtemp(path.join(tmpdir(), 'tf-switch-replay-'));
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(path.join(workspace, 'src'));
  const edit = async content => {
    await writeFile(path.join(workspace, 'src/app.mjs'), content);
    return computeSourceHash([{ path: 'src/app.mjs', content }]);
  };
  const first = await edit('export const revision = 1;');
  let starts = 0, mode = 'fixed';
  const ctx = { ...context, workspace, startRuntime: () => { starts++; return serve(mode); } };
  const call = { name: 'probe_browser', arguments: { steps } };
  const initial = await dispatchCoderToolCall(ctx, call, {}, {});
  assert.equal(initial.output.ok, true, initial.output.error);
  assert.equal(starts, 2);
  await replaySavedSwitch(ctx, first);
  assert.equal(starts, 2, 'no duplicate check on unchanged code');
  const second = await edit('export const revision = 2;');
  await replaySavedSwitch(ctx, second);
  assert.equal(starts, 4);
  assert.equal(sessionEvidence(ctx, second).windows.gap.ok, true);
  assert.equal(sessionEvidence(ctx, second).replayed, true);
  mode = 'unauthorized';
  const broken = await edit('export const revision = 3;');
  await replaySavedSwitch(ctx, broken);
  assert.equal(sessionEvidence(ctx, broken).ok, false);
  assert.match(ctx.pendingProbeError, /401/u);
  assert.equal(starts, 5);
  await replaySavedSwitch(ctx, broken);
  assert.equal(starts, 5, 'retain the actual failure');
  assert.doesNotMatch(JSON.stringify(ctx.switchCheck), /"steps"|reader|owner/u);
});
