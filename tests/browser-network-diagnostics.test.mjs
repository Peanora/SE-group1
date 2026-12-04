import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBrowserNetworkDiagnostics } from '../lib/browser-network-diagnostics.mjs';
import { browserScenarioPolicyHash, runBrowserScenarios } from '../lib/browser-scenarios.mjs';
import { validateProjectFiles } from '../lib/project-files.mjs';
import { compileManifest, createVerificationControl } from '../lib/verification-contract.mjs';

const resourceText = 'Failed to load resource: the server responded with a status of 409 (Conflict)';
const origin = 'http://127.0.0.1:45211';
const url = origin + '/api/items';
const rejection = { method: 'POST', path: '/api/items', status: 409 };

async function diagnosticsFixture() {
  const cdp = new EventEmitter();
  cdp.send = async () => {};
  cdp.detach = async () => {};
  const witnesses = [];
  let denied = 0;
  const diagnostics = await createBrowserNetworkDiagnostics({ context: { newCDPSession: async () => cdp }, page: {}, origin,
    onExpected: witness => witnesses.push(witness), onDenied: () => denied++ });
  const request = (id, data = {}) => cdp.emit('Network.requestWillBeSent', {
    requestId: id, request: { method: 'POST', url }, type: 'Fetch', ...data,
  });
  const response = (id, data = {}) => cdp.emit('Network.responseReceived', {
    requestId: id, type: 'Fetch', response: { url, status: 409, statusText: 'Conflict', ...data },
  });
  const log = (id, data = {}) => cdp.emit('Log.entryAdded', {
    entry: { source: 'network', level: 'error', url, text: resourceText, networkRequestId: id, ...data },
  });
  const consoleError = (args = [], message = resourceText) => diagnostics.consoleError({
    text: () => message, args: () => args, location: () => ({ url, lineNumber: 0, columnNumber: 0 }),
  });
  return { diagnostics, request, response, log, consoleError, witnesses, denied: () => denied };
}

test('trusted network log matches one approved action request and one resource console message', async () => {
  const f = await diagnosticsFixture();
  f.diagnostics.begin('submit', [rejection]);
  f.request('1');
  f.consoleError();
  f.response('1');
  f.log('1');
  await f.diagnostics.end();
  await f.diagnostics.check();
  assert.deepEqual(f.witnesses, [{ stepId: 'submit', ...rejection }]);
  assert.equal(f.denied(), 0);
  f.consoleError();
  await f.diagnostics.check();
  assert.equal(f.denied(), 1, 'one observation must not clear multiple resource errors');
});

test('console API, unapproved request IDs, wrong methods, redirects and cached responses cannot claim a rejection', async () => {
  for (const provoke of [
    f => { f.consoleError([{}]); },
    f => { f.request('a'); f.response('a'); f.log('b'); f.consoleError(); },
    f => { f.request('a', { request: { method: 'GET', url } }); f.response('a'); f.log('a'); f.consoleError(); },
    f => { f.request('a'); f.request('a', { redirectResponse: {} }); f.response('a'); f.log('a'); f.consoleError(); },
    f => { f.request('a'); f.response('a', { fromDiskCache: true }); f.log('a'); f.consoleError(); },
    f => { f.request('a'); f.response('a', { status: 500 }); f.log('a'); f.consoleError(); },
    f => { f.request('a'); f.response('a'); f.log('a', { text: resourceText + ' suffix' }); f.consoleError(); },
  ]) {
    const f = await diagnosticsFixture();
    f.diagnostics.begin('submit', [rejection]);
    provoke(f);
    await f.diagnostics.end();
    await f.diagnostics.check();
    assert.deepEqual(f.witnesses, []);
    assert.ok(f.denied() > 0);
  }
});

const configuration = { projectId: 'network-fixture', runId: 'run', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) };
const step = (id, op, fields) => ({ id, op, session: 'reader', requirementIds: ['R1'], ...fields });
const realSandbox = process.env.TASKFLOW_TEST_REAL_SANDBOX === '1' && process.env.EXECUTION_SANDBOX_EXE;

function nativeFixture(mode) {
  const steps = [step('home', 'goto', { path: '/' })];
  if (mode === 'outside-action') steps.push(step('other-click', 'click', { testId: 'other' }));
  steps.push(step('submit', 'click', { testId: 'submit' }), step('result', 'text', { testId: 'result', value: 'Duplicate rejected' }));
  const proposal = {
    version: 1, id: 'network', name: 'Browser network diagnostics', sessions: [],
    steps: [{ id: 'duplicate', type: 'request', dependsOn: [], requirementIds: ['R1'],
      request: { id: 'duplicate-call', method: 'POST', path: '/api/items', assertions: [{ id: 'expected-conflict', op: 'status', value: 409 }] } }],
    browser: { version: 1, sessions: ['reader'], steps },
    behaviorCoverage: {
      requirements: [{ id: 'R1', behaviors: [{ id: 'R1-B1', description: 'A duplicate item is rejected and shows a message.', kind: 'either' }] }],
      mappings: [
        { behaviorId: 'R1-B1', scenarioId: 'http', operationStepIds: ['step:duplicate'], assertionStepIds: ['check:expected-conflict'] },
        { behaviorId: 'R1-B1', scenarioId: 'browser', operationStepIds: ['submit'], assertionStepIds: ['result'] },
      ],
    },
  };
  const control = createVerificationControl(), args = { proposal, requirements: ['R1'], binding: configuration };
  const approval = control.approve(args);
  const manifest = compileManifest({ ...args, approval });
  control.beginCoding(approval);
  const markup = '<!doctype html><meta name="viewport" content="width=device-width"><button data-testid="submit">Submit</button><button data-testid="other">Other</button><output data-testid="result">Waiting</output><script src="/app.js"></script>';
  const script = `const result = document.querySelector('output');
    const send = url => fetch(url, { method: 'POST' });
    document.querySelector('[data-testid=other]').onclick = () => send('/api/items');
    document.querySelector('[data-testid=submit]').onclick = async () => {
      const response = await send('/api/items');
      ${mode === 'foreign-response' ? "await send('/api/foreign');" : ''}
      ${mode === 'console-api' ? `console.error(${JSON.stringify(resourceText)});` : ''}
      if (response.status === 409) result.textContent = 'Duplicate rejected';
    };`;
  const app = `export function createApp() {
    return { handle({ path }) {
      if (path === '/') return { status: 200, headers: { 'content-type': 'text/html' }, body: ${JSON.stringify(markup)} };
      if (path === '/app.js') return { status: 200, headers: { 'content-type': 'text/javascript' }, body: ${JSON.stringify(script)} };
      if (path.startsWith('/api/')) return { status: 409, headers: { 'content-type': 'application/json' }, body: '{}' };
      return { status: 204, headers: {}, body: '' };
    } };
  }`;
  const files = validateProjectFiles([{ path: 'src/app.mjs', content: app }]);
  return { files, manifest, binding: { ...configuration, taskId: 'fixture', attemptId: mode, candidateCommit: 'c'.repeat(40),
    sourceHash: createHash('sha256').update(JSON.stringify(files)).digest('hex'), manifestHash: manifest.manifestHash,
    browserPolicyHash: browserScenarioPolicyHash, reviewPolicyHash: 'd'.repeat(64) } };
}

for (const mode of ['expected', 'foreign-response', 'console-api', 'outside-action']) {
  test(`real Edge network guard handles ${mode}`, { skip: !realSandbox, timeout: 75000 }, async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'browser-network-'));
    const report = await runBrowserScenarios({ ...nativeFixture(mode), rootDir, executable: process.env.EXECUTION_SANDBOX_EXE });
    const reportPath = path.join(rootDir, 'report.json');
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    console.log('Native browser network evidence: ' + reportPath);
    assert.equal(report.status, mode === 'expected' ? 'passed' : 'failed', JSON.stringify(report));
    assert.equal(report.terminationConfirmed, true);
    if (mode === 'expected') {
      assert.deepEqual(report.expectedNetworkRejections, ['DESKTOP', 'MOBILE'].map(view => ({
        checkId: `BROWSER-${view}-submit`, stepId: 'submit', ...rejection,
      })));
      assert.ok(report.checks.filter(check => check.id.endsWith('-result')).every(({ passed, actual }) => passed && actual === 'Duplicate rejected'));
    } else {
      assert.ok(report.checks.some(({ passed, actual }) => !passed && typeof actual === 'string' && actual.includes('console_error')));
      if (mode === 'outside-action') assert.equal(report.expectedNetworkRejections, undefined);
    }
  });
}
