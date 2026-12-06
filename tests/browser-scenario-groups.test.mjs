import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  browserScenarioChecks, browserScenarioExpectedProcesses, browserScenarioGroups, browserScenarioPolicyHash,
  normalizeBrowserScenario,
} from '../lib/browser-scenario-contract.mjs';
import { createBrowserScenarioService, runBrowserScenarios } from '../lib/browser-scenarios.mjs';
import { validateProjectFiles } from '../lib/project-files.mjs';
import { compileManifest, createVerificationControl } from '../lib/verification-contract.mjs';
import { browserEngineeringIssues, browserStageShapeIssue } from '../lib/verification-task-scope-inference.mjs';

const step = (id, session, op, data) => ({ id, session, op, requirementIds: ['R1'], ...data });
const text = (id, session, value, testId = 'state') => step(id, session, 'text', { testId, value });
const goto = (id, session) => step(id, session, 'goto', { path: '/' });
const browserDefinition = () => ({
  version: 1,
  sessions: ['save', 'clean'],
  groups: [{ id: 'persistence', sessions: ['save'] }, { id: 'clean-start', sessions: ['clean'] }],
  limits: { timeoutMs: 60000, actionTimeoutMs: 10000 },
  steps: [
    goto('before-save', 'save'),
    text('initial', 'save', 'empty'),
    goto('clean-home', 'clean'),
    step('save-value', 'save', 'click', { testId: 'save' }),
    text('ready-to-restart', 'save', 'saved'),
    step('restart', 'save', 'relaunchBrowser', { path: '/' }),
    text('read-after-restart', 'save', 'saved'),
    text('new-profile', 'save', 'fresh-profile', 'profile'),
    text('clean-runtime', 'clean', 'empty'),
  ],
});

test('group normalization partitions sessions and preserves unique flattened check IDs', () => {
  const raw = browserDefinition();
  const normalized = normalizeBrowserScenario(raw, ['R1']);
  const [first, second] = browserScenarioGroups(normalized);
  assert.deepEqual(first.steps.map(item => item.id), ['before-save', 'initial', 'save-value',
    'ready-to-restart', 'restart', 'read-after-restart', 'new-profile']);
  assert.deepEqual(second.steps.map(item => item.id), ['clean-home', 'clean-runtime']);
  assert.deepEqual(browserScenarioExpectedProcesses(normalized), { runtime: 4, browser: 3 });
  raw.groups[0].sessions.push('elsewhere');
  assert.deepEqual(first.sessions, ['save']);
  const checks = browserScenarioChecks(normalized);
  assert.equal(new Set(checks.map(item => item.id)).size, checks.length);
  for (const view of ['DESKTOP', 'MOBILE']) {
    assert.ok(checks.some(item => item.id === `BROWSER-${view}-clean-start-GUARD`));
    assert.ok(checks.some(item => item.id === `BROWSER-${view}-persistence-GUARD`));
    assert.deepEqual(checks.find(item => item.id === `BROWSER-${view}-restart`).expected, {
      path: '/', processRestarted: true, sameOrigin: true,
    });
  }
});

test('group contract rejects ambiguous isolation, unchecked groups and unsafe relaunch steps', () => {
  for (const edit of [
    raw => { raw.groups[1].sessions.push('save'); },
    raw => { raw.groups[1].sessions = ['foreign']; },
    raw => { raw.groups[1].id = raw.groups[0].id; },
    raw => { raw.groups.pop(); },
    raw => { raw.steps[0].id = 'clean-start-GUARD'; },
    raw => { raw.steps = raw.steps.filter(item => item.id !== 'clean-runtime'); },
    raw => { raw.steps[5].path = '//external.invalid/'; },
    raw => { raw.steps[0] = raw.steps.splice(5, 1)[0]; },
    raw => { raw.steps.splice(6, 0, { ...raw.steps[5], id: 'restart-again' }); },
    raw => { raw.steps = raw.steps.filter(item => !['read-after-restart', 'new-profile'].includes(item.id)); },
    raw => { raw.groups = [{ id: 'both', sessions: ['save', 'clean'] }]; },
  ]) {
    const raw = browserDefinition();
    edit(raw);
    assert.throws(() => normalizeBrowserScenario(raw, ['R1']), { code: 'invalid_browser_scenario' });
  }
});

test('legacy plans retain one scenario and unchanged guard IDs', () => {
  const raw = { version: 1, sessions: ['same'], steps: [goto('home', 'same'), text('result', 'same', 'ready')] };
  const normalized = normalizeBrowserScenario(raw, ['R1']);
  assert.equal(Object.hasOwn(normalized, 'groups'), false);
  assert.deepEqual(browserScenarioGroups(normalized), [{ id: null, sessions: raw.sessions, steps: raw.steps }]);
  assert.deepEqual(browserScenarioExpectedProcesses(normalized), { runtime: 2, browser: 1 });
  assert.ok(browserScenarioChecks(normalized).some(item => item.id === 'BROWSER-MOBILE-GUARD'));
});

test('each declared group gets the step budget and keeps the total bounded', () => {
  const raw = browserDefinition();
  for (let i = 0; i < 56; i++) raw.steps.push(text('more-' + i, 'clean', 'empty'));
  assert.equal(browserStageShapeIssue(raw, 60), null);
  assert.equal(normalizeBrowserScenario(raw, ['R1']).steps.length, 65);
  raw.steps.push(text('more-final', 'clean', 'empty'), text('more-exceeded', 'clean', 'empty'), text('past-limit', 'clean', 'empty'));
  assert.equal(browserStageShapeIssue(raw, 60).field, 'groups[1]');
  assert.throws(() => normalizeBrowserScenario(raw, ['R1']), { code: 'invalid_browser_scenario' });
});

test('engineering diagnostics keep fixture state within the group and recognize restarted pages', () => {
  const raw = {
    version: 1, sessions: ['initial', 'independent'],
    groups: [{ id: 'original', sessions: ['initial'] }, { id: 'separate', sessions: ['independent'] }],
    steps: [
      goto('first', 'initial'),
      step('populated', 'initial', 'count', { testId: 'task-card', value: 2 }),
      step('relaunch-detail', 'initial', 'relaunchBrowser', { path: '/detail' }),
      text('after', 'initial', 'Restored record'),
      goto('other', 'independent'),
      step('other-clean', 'independent', 'count', { testId: 'task-card', value: 0 }),
    ],
  };
  const contract = { roleDefinitions: [{ text: '单一使用者，无需登录' }], views: [
    { path: '/', selectors: [{ testId: 'task-card', role: 'listitem' }] },
    { path: '/detail', selectors: [{ testId: 'state', role: 'output' }] },
  ] };
  assert.deepEqual(browserEngineeringIssues(normalizeBrowserScenario(raw, ['R1']), contract), []);
  delete raw.groups;
  const [sharedData] = browserEngineeringIssues(normalizeBrowserScenario(raw, ['R1']), contract);
  assert.equal(sharedData.stepId, 'other-clean');
  assert.match(sharedData.message, /共享应用数据/u);
});

function fixture(browser, files) {
  const base = { projectId: 'browser-group-fixture', runId: 'run', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) };
  const proposal = {
    version: 1, id: 'browser-groups', name: 'Group isolation and persistence',
    sessions: [],
    steps: [{ id: 'http', type: 'request', dependsOn: [], requirementIds: ['R1'],
      request: { id: 'ready', method: 'GET', path: '/api/status', assertions: [{ id: 'ok', op: 'status', value: 200 }] } }],
    browser,
  };
  const control = createVerificationControl();
  const args = { proposal, requirements: ['R1'], binding: base };
  const approval = control.approve(args);
  const manifest = compileManifest({ ...args, approval });
  control.beginCoding(approval);
  const binding = {
    ...base, taskId: 'task', attemptId: 'attempt', candidateCommit: 'd'.repeat(40),
    sourceHash: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
    manifestHash: manifest.manifestHash, browserPolicyHash: browserScenarioPolicyHash, reviewPolicyHash: 'e'.repeat(64),
  };
  return { manifest, binding, files };
}

test('unconfirmed browser termination blocks restart, later result and verdict', async () => {
  const browser = {
    version: 1, sessions: ['one'], groups: [{ id: 'relaunch', sessions: ['one'] }],
    steps: [goto('home', 'one'), step('restart', 'one', 'relaunchBrowser', { path: '/' }), text('after', 'one', 'result')],
  };
  const files = validateProjectFiles([{ path: 'src/app.mjs', content: 'export function createApp() {}\n' }]);
  let launched = 0, groupRuntimeStopped = false, currentUrl = 'about:blank', viewport;
  const fakePage = {
    url: () => currentUrl, on() {},
    async goto(target) { currentUrl = target; return { status: () => 200 }; },
  };
  const fakeContext = {
    setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, route() {}, routeWebSocket() {}, on() {}, close() {},
    async newPage() { return fakePage; },
    async newCDPSession() {
      return { detach() {}, send(method) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
        return { result: { value: { width: viewport.width, scroll: viewport.width } } };
      } };
    },
  };
  const run = createBrowserScenarioService({
    async startRuntime() {
      return { url: 'http://127.0.0.1:45201', stop() {
        groupRuntimeStopped = true;
        return { status: 'stopped', exitCode: 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true };
      } };
    },
    async launchBrowser() {
      launched++;
      return { pid: 3210, version: 'fake-edge-test-fixture', browser: {
        isConnected: () => true, async newContext(options) { viewport = options.viewport; return fakeContext; },
      }, close: async () => ({ pid: 3210, status: 'reconciliation_required', terminationConfirmed: false }) };
    },
  });
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'browser-group-fault-'));
  const report = await run({ ...fixture(browser, files), rootDir });
  assert.equal(report.status, 'reconciliation_required', JSON.stringify(report));
  assert.equal(launched, 1);
  assert.equal(groupRuntimeStopped, true);
  assert.equal(report.checks.find(item => item.id === 'BROWSER-DESKTOP-home').passed, true);
  const restart = report.checks.find(item => item.id === 'BROWSER-DESKTOP-restart');
  assert.equal(restart.passed, false);
  assert.deepEqual(JSON.parse(restart.actual).observed, { previousBrowserPid: 3210, terminationConfirmed: false });
  assert.equal(report.checks.find(item => item.id === 'BROWSER-DESKTOP-after').passed, false);
  assert.equal(report.checks.at(-1).passed, false);
});

const realSandbox = process.env.TASKFLOW_TEST_REAL_SANDBOX === '1' && process.env.EXECUTION_SANDBOX_EXE;
test('real grouped Edge verifies SQLite state after process replacement and independent group starts', { skip: !realSandbox, timeout: 75000 }, async () => {
  const files = validateProjectFiles([
    { path: 'src/app.mjs', content: `import { readFile } from 'node:fs/promises';
      import { DatabaseSync } from 'node:sqlite';
      export function createApp({ databasePath }) {
        const db = new DatabaseSync(databasePath);
        db.exec('CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
        const read = db.prepare('SELECT value FROM settings WHERE id = 1');
        const save = db.prepare('INSERT INTO settings VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value');
        return { close() { db.close(); }, async handle({ method, path }) {
          if (path === '/api/status') {
            if (method === 'POST') save.run('saved');
            return { status: 200, headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ value: read.get()?.value ?? 'empty' }) };
          }
          const file = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'] }[path];
          return file ? { status: 200, headers: { 'content-type': file[1] },
            body: await readFile(new URL('../public/' + file[0], import.meta.url), 'utf8') }
            : { status: 204, headers: {}, body: '' };
        } };
      }` },
    { path: 'public/index.html', content: `<!doctype html><meta name="viewport" content="width=device-width">
      <button data-testid="save">Save</button><p data-testid="state">loading</p><p data-testid="profile"></p><script type="module" src="/app.js"></script>` },
    { path: 'public/app.js', content: `const state = document.querySelector('[data-testid=state]');
      const profile = document.querySelector('[data-testid=profile]');
      profile.textContent = localStorage.getItem('profile') ?? 'fresh-profile';
      async function read(method = 'GET') {
        const response = await fetch('/api/status', { method });
        state.textContent = (await response.json()).value;
      }
      await read();
      document.querySelector('button').addEventListener('click', async () => {
        localStorage.setItem('profile', 'old-profile');
        await read('POST');
      });` },
  ]);
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'browser-group-native-'));
  const input = fixture(browserDefinition(), files);
  const report = await runBrowserScenarios({ ...input, rootDir, executable: process.env.EXECUTION_SANDBOX_EXE });
  const reportPath = path.join(rootDir, 'report.json');
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log('Native browser evidence: ' + reportPath);
  assert.equal(report.status, 'passed', JSON.stringify(report));
  assert.deepEqual(report.binding, input.binding);
  assert.equal(report.terminationConfirmed, true);
  assert.equal(report.processes.filter(item => item.kind === 'runtime').length, 4);
  const browsers = report.processes.filter(item => item.kind === 'browser');
  assert.equal(browsers.length, 3);
  assert.equal(new Set(browsers.map(item => item.pid)).size, 3);
  for (const view of ['DESKTOP', 'MOBILE']) {
    const check = id => report.checks.find(item => item.id === `BROWSER-${view}-${id}`);
    const proof = JSON.parse(check('restart').actual);
    assert.equal(proof.processRestarted && proof.sameOrigin && proof.terminationConfirmed, true);
    assert.notEqual(proof.previousBrowserPid, proof.browserPid);
    assert.equal(check('read-after-restart').actual, 'saved');
    assert.equal(check('new-profile').actual, 'fresh-profile');
    assert.equal(check('clean-runtime').actual, 'empty');
  }
});

test('browser contract validation reports exact failing step id and field for repair diagnostics', () => {
  assert.throws(
    () => normalizeBrowserScenario({
      version: 1,
      sessions: ['user'],
      steps: [
        { id: 'b1-home', session: 'user', requirementIds: ['REQ-1'], op: 'goto', path: '/' },
        { id: 'b2-result-3.5', session: 'user', requirementIds: ['REQ-1'], op: 'text', testId: 'result', value: '3.5' },
      ],
    }, ['REQ-1']),
    error => error.code === 'invalid_browser_scenario'
      && error.message.includes('浏览器声明式清单结构、路径或预算无效')
      && error.message.includes('b2-result-3.5'),
  );
});
