import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { computeSourceHash } from '../lib/agentic/coder.mjs';
import { createAttemptVerification } from '../lib/agentic/nodes/acceptance.mjs';
import { apiTestNode } from '../lib/agentic/nodes/api-test.mjs';
import { e2eTestNode } from '../lib/agentic/nodes/e2e-test.mjs';
import { createDeliveryContext, cleanupDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { parseCliArgs, runEvaluationSuite } from '../scripts/eval-pipeline.mjs';
import { freezeScenarios, compileChecks } from '../lib/agentic/acceptance/scenarios.mjs';

const incremental = () => import('../lib/agentic/acceptance/incremental.mjs');
const plans = () => import('../lib/agentic/acceptance/slice-cases.mjs');
const cases = [
  { id: 'TC-001', layer: 'api', reqIds: ['REQ-001'], title: 'Login' },
  { id: 'TC-002', layer: 'api', reqIds: ['REQ-001', 'REQ-002'], title: 'Stock' },
  { id: 'TC-003', layer: 'e2e', reqIds: ['REQ-001', 'REQ-002'], title: 'Borrow' },
  { id: 'TC-004', layer: 'api', reqIds: ['NFR-001'], title: 'Persistence' },
];
const tasks = [
  { id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] },
  { id: 'TASK-002', requirementIds: ['REQ-002'], writePaths: ['src/app.mjs'] },
  { id: 'TASK-003', requirementIds: ['REQ-001', 'REQ-002'], writePaths: ['public/index.html'] },
].map(t => ({ ...t, title: t.id, acceptance: ['Test ' + t.id] }));
const files = [
  { path: 'src/app.mjs', content: 'export function createApp() { return {}; }' },
  { path: 'public/index.html', content: '<main>Borrow</main>' },
];
const login = { method: 'POST', path: '/login', status: 200, login: 'student', cookie: { name: 'sid', httpOnly: true } };
const stock = { path: '/stock', as: 'student', status: 200, contains: { items: { id: '{e}', stock: 4 } } };
const draft = {
  fixtures: { student: [login], unused: [login] },
  cases: [{ id: 'TC-001', checks: [{ use: 'student' }, { path: '/me', as: 'student', status: 200, equals: { role: 'student' } }] }],
};
const borrow = {
  fixtures: { equipment: [{ use: 'student' }, { path: '/equipment', method: 'POST', as: 'student', status: 201, saveId: 'e', idField: 'item.id' }] },
  cases: [{ id: 'TC-002', checks: [
    { use: 'student' }, { use: 'equipment' },
    { path: '/reserve/{e}', method: 'POST', as: 'student', body: { id: '{e}' }, status: 200, concurrent: { status: 409 } },
    stock,
  ] }, { id: 'TC-004', checks: [{ use: 'equipment' }, { ...stock, restart: true }] }],
};

async function temp(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf-qa-slice-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

test('new cases wait for the last relevant server dependency, not UI delivery, and every enabled slice gets a check', async () => {
  const { sliceCases } = await plans();
  const assigned = layer => tasks.map(task => sliceCases(tasks, cases, task, layer).map(item => item.id));
  assert.deepEqual(assigned('api'), [['TC-001'], ['TC-002', 'TC-004'], []]);
  assert.deepEqual(assigned('e2e'), [[], [], ['TC-003']]);
  assert.deepEqual(sliceCases(tasks, [], tasks[0], 'api')[0].reqIds, ['REQ-001']);
  const typed = { ...cases[0], checks: [login] };
  const { prepareSliceApi } = await plans();
  const { api } = await prepareSliceApi({ ctx: { specResult: { spec: {} } }, cases: [typed], chat() { assert.fail(); } });
  assert.deepEqual(api, freezeScenarios([typed]));
});

test('frozen fixture reuse rejects ambiguity, missing tests, changed logins and circular setup', async () => {
  const { compileSliceCases } = await plans();
  const first = compileSliceCases([cases[0]], draft, {});
  assert.deepEqual(Object.keys(first.fixtures), ['student']);
  const next = compileSliceCases([cases[1], cases[3]], borrow, first.fixtures);
  assert.equal(next.api[0].checks.filter(c => c.login).length, 1);
  assert.throws(() => compileSliceCases([cases[0]], draft, first.fixtures), /redefined/u);
  assert.throws(() => compileSliceCases([cases[0]], { cases: [] }, {}), /exactly/u);
  const empty = { cases: [{ id: 'TC-001', checks: [{ path: '/', status: 200 }] }] };
  assert.throws(() => compileSliceCases([cases[0]], empty, {}), /observable/u);
  assert.throws(() => compileSliceCases([cases[0]], { ...draft, fixtures: { student: [{ use: 'student' }] } }, {}), /recursive/u);
  const freeze = step => freezeScenarios([{ ...cases[0], checks: [login, step] }]);
  assert.throws(() => freeze({ path: '/stock', status: 200 }), /identity/u);
  assert.throws(() => freeze({ ...stock, as: 'admin' }), /role/u);
  assert.throws(() => freeze(stock), /identifier/u);
  assert.throws(() => freeze({ ...stock, contains: { items: {} } }), /empty row/u);
  assert.throws(() => freeze({ ...stock, contains: undefined, concurrent: { status: 409, ignore: true } }), /concurrent/u);
  assert.doesNotThrow(() => freeze({ path: '/stock', status: 401, as: 'guest' }));
});

function protocol(requests, options) {
  return async () => {
    let reservations = 0;
    const server = createServer(async (req, res) => {
      requests.push(req.url);
      res.setHeader('Content-Type', 'application/json');
      const respond = (status, data) => { res.statusCode = status; res.end(JSON.stringify(data)); };
      if (req.url === '/login') {
        res.setHeader('Set-Cookie', 'sid=student; Path=/; HttpOnly');
        return respond(200, {});
      }
      if (req.headers.cookie !== 'sid=student' || (options.expired && req.url === '/stock')) return respond(401, { error: 'unauthorized' });
      if (req.url === '/me') return respond(200, { role: 'student' });
      if (req.url === '/equipment') return respond(201, { item: { id: 42 } });
      if (req.url === '/reserve/42') {
        let body = '';
        for await (const chunk of req) body += chunk;
        if (JSON.parse(body).id !== 42) return respond(400, {});
        return respond(reservations++ ? 409 : 200, {});
      }
      return respond(200, { items: [{ id: 42, stock: 4 }] });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { url: 'http://127.0.0.1:' + server.address().port, async stop() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      return { terminationConfirmed: true, sourceUnchanged: true };
    } };
  };
}

const browserTestCode = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { openPage } from "./harness.mjs";',
  'test("[TC-003] [REQ-001] [REQ-002] Borrow", async () => {',
  '  for (const viewport of ["desktop", "mobile"]) {',
  '    const s = await openPage({viewport});',
  '    assert.equal(await s.page.title(), "Borrow");',
  '    await s.close();',
  '  }',
  '});',
].join('\n');

async function mockBrowser(rootDir) {
  const file = path.join(rootDir, 'mock-pw.mjs');
  await writeFile(file, [
    'export const chromium = { async connect() { return {',
    '  async newContext() { return { async newPage() { return {',
    '    route() {}, on() {}, async goto() {}, async title() { return "Borrow"; },',
    '  }; }, async close() {} }; }, async close() {}',
    '}; } };',
  ].join('\n'));
  return { version: 'mock', wsEndpoint: 'mock', playwrightModuleUrl: pathToFileURL(file).href,
    close: async () => ({ kind: 'browser', terminationConfirmed: true }) };
}

async function fixture(t, options = {}) {
  const { activateSliceTests, verifyIncrement } = await incremental();
  const rootDir = await temp(t);
  const requests = [];
  const generations = [];
  const ctx = await createDeliveryContext({
    rootDir, requirements: 'Log in and borrow.', executable: null, useSandbox: false,
    startRuntime: protocol(requests, options), stopOnFirstFailure: true,
    launchBrowser: () => mockBrowser(rootDir),
    llmForRole: () => ({ async chat(req) {
      generations.push(req.purpose);
      const reply = data => ({ finishReason: 'stop', content: JSON.stringify(data) });
      if (req.purpose === 'slice_api_TASK-001') return reply(draft);
      if (req.purpose === 'slice_api_TASK-002') {
        const prompt = JSON.parse(req.messages.at(-1).content);
        assert.deepEqual(prompt.savedFixtures, { student: [login] });
        assert.deepEqual(prompt.cases.map(row => row.id), ['TC-002', 'TC-004']);
        return reply(borrow);
      }
      if (req.purpose === 'slice_browser_TASK-003') return reply({ browserTestCode: options.code ?? browserTestCode });
      assert.fail('No final generation or triage allowed');
    } }),
  });
  t.after(() => cleanupDeliveryContext(ctx));
  const units = [];
  const sourceHash = computeSourceHash(files);
  Object.assign(ctx, {
    taskPlan: { tasks, planRevision: 'mock' }, testCases: cases, specResult: { spec: { requirements: [] } },
    lastCoding: { files, sourceHash, candidateCommit: 'a'.repeat(40), sliceTests: units, taskLedger: {}, layerCommits: [] },
    attemptNumber: 1, attemptVerification: createAttemptVerification(null),
  });
  async function verify(task) {
    const { unit, summary } = await verifyIncrement(ctx, {
      tasks, task, files, units, sourceHash, signal: ctx.combinedSignal, probeStates: [],
    });
    units.push(unit);
    ctx.lastCoding.layerCommits.push({ taskId: task.id });
    ctx.lastCoding.taskLedger[task.id] = { taskId: task.id, sourceHash, checkEvidence: { independent: summary } };
    return summary;
  }
  async function finish() {
    for (const task of tasks) await verify(task);
    activateSliceTests(ctx, ctx.lastCoding);
  }
  return { ctx, verify, finish, requests, generations };
}

test('independent API and E2E accumulate, reset sessions, bind numeric IDs, preserve race conditions and replay without new model calls', async t => {
  const { finish, ctx, generations, requests } = await fixture(t);
  await finish();
  assert.equal(requests.filter(path => path === '/reserve/42').length, 4);
  assert.deepEqual(ctx.lastCoding.taskLedger['TASK-003'].checkEvidence.independent.viewports, ['desktop', 'mobile']);
  await apiTestNode.run(ctx);
  await e2eTestNode.run(ctx);
  assert.equal(ctx.attemptVerification.httpExecution.http.passed, 3);
  assert.equal(ctx.attemptVerification.browserExecution.browserSuite.passed, 1);
  assert.deepEqual(generations, ['slice_api_TASK-001', 'slice_api_TASK-002', 'slice_browser_TASK-003']);
  const last = ctx.lastCoding.taskLedger['TASK-003'].checkEvidence.independent;
  assert.equal(ctx.attemptVerification.scripts.httpHash, last.httpHash);
  assert.equal(ctx.attemptVerification.scripts.browserHash, last.browserHash);
  assert.equal(ctx.attemptVerification.scripts.httpTestCode, compileChecks([...ctx.sliceTests].reverse().flatMap(unit => unit.api)));
  assert.equal(ctx.attemptVerification.scripts.browserTestCode, browserTestCode);
  await checkArchive(ctx);
});

async function checkArchive(ctx) {
  const { sealAgenticDeliveryArchive, verifyAgenticDeliveryArchive } = await import('../lib/agentic/delivery/archive.mjs');
  const { collectAttemptExecution } = await import('../lib/agentic/nodes/acceptance.mjs');
  const { candidateCommit, sourceHash } = ctx.lastCoding;
  const acceptance = {
    candidateCommit, sourceHash, status: 'passed', routing: 'accepted', evidenceIndex: '# Evidence',
    scripts: ctx.attemptVerification.scripts, execution: collectAttemptExecution(ctx),
    review: { verdict: 'pass', openBlockingIssues: 0, advisories: [] },
  };
  const { zipBytes, sha256, manifest } = await sealAgenticDeliveryArchive({
    spec: {}, requirements: ctx.effectiveRequirements, testCases: cases, files, candidateCommit, acceptance, requireViewports: true,
  });
  assert.equal(manifest.httpTestHash, acceptance.scripts.httpHash);
  assert.equal(manifest.browserTestHash, acceptance.scripts.browserHash);
  const replay = await verifyAgenticDeliveryArchive({
    zipBytes, expectedSha256: sha256, outputDir: ctx.rootDir, startRuntime: ctx.startRuntime, launchBrowser: ctx.launchBrowser,
    executable: null, stopOnFirstFailure: true,
  });
  assert.equal(replay.http.passed, 3);
  assert.deepEqual(replay.browserSuite.viewports, ['desktop', 'mobile']);
  assert.equal(replay.status, 'checks_passed_cold_start_skipped');
}

test('unauthorized stock response identifies the original request before reading rows or executing another case', async t => {
  const { verify, requests } = await fixture(t, { expired: true });
  await verify(tasks[0]);
  requests.length = 0;
  await assert.rejects(verify(tasks[1]), /TC-002.*step 4 GET \/stock as student: Expected HTTP 200, received 401/u);
  assert.deepEqual(requests, ['/login', '/equipment', '/reserve/42', '/reserve/42', '/stock']);
});

test('a browser script mentioning both viewports must actually visit both', async t => {
  const code = browserTestCode.replace('openPage({viewport})', 'openPage({viewport:"desktop"})');
  const { finish } = await fixture(t, { code });
  await assert.rejects(finish(), /viewport coverage.*mobile/u);
});

test('final replay fails closed on modified scripts without regenerating acceptance', async t => {
  const { finish, ctx, generations } = await fixture(t);
  await finish();
  ctx.attemptVerification.scripts.httpTestCode += '\n// changed';
  await apiTestNode.run(ctx);
  assert.match(ctx.attemptVerification.httpExecution.http.failures[0].message, /do not match/u);
  assert.equal(generations.length, 3);
});

test('strict evaluation makes no repair call after invalid specification or test output', async t => {
  const { runSharedSpecStage } = await import('../lib/agentic/workflow/shared-stages.mjs');
  const { generateAcceptanceScripts } = await import('../lib/agentic/acceptance.mjs');
  const called = [];
  const ctx = await createDeliveryContext({
    rootDir: await temp(t), requirements: 'Approve once.', stopOnFirstFailure: true,
    llmForRole: role => ({ async chat() {
      called.push(role);
      return { content: 'invalid', finishReason: 'stop' };
    } }),
  });
  t.after(() => cleanupDeliveryContext(ctx));
  const input = { requirements: ctx.effectiveRequirements, signal: ctx.combinedSignal };
  await assert.rejects(runSharedSpecStage({ ...input, llm: ctx.guardedLlm('spec') }));
  assert.deepEqual(called, ['spec']);
  await assert.rejects(generateAcceptanceScripts({
    ...input, llm: ctx.guardedLlm('verification'), candidateFiles: files,
    testSwitches: { runApiTest: true, runE2eTest: false }, isolated: true,
  }));
  assert.deepEqual(called, ['spec', 'verification']);
});

test('strict model error cancels later roles even if an optional caller swallowed the rejection', async t => {
  const called = [];
  const ctx = await createDeliveryContext({
    rootDir: await temp(t), requirements: 'QA', stopOnFirstFailure: true,
    llmForRole: role => ({ async chat() { called.push(role); throw new Error('model-failed'); } }),
  });
  t.after(() => cleanupDeliveryContext(ctx));
  await assert.rejects(ctx.guardedLlm('coding').chat({}), /model-failed/u);
  await assert.rejects(ctx.guardedLlm('verification').chat({}), /model-failed/u);
  assert.deepEqual(called, ['coding']);
  assert.equal(ctx.totalCalls, 1);
});

test('strict evaluation stops after a single failed preset and does not retry or start another benchmark', async t => {
  const args = parseCliArgs(['--stop-on-first-failure', '--case', '02-stateful-workflow', '--ablation', 'full,no_review']);
  assert.equal(args.stopOnFirstFailure, true);
  const seen = [];
  const report = await runEvaluationSuite({ ...args, outDir: await temp(t), runDelivery: async options => {
    seen.push(options.stopOnFirstFailure);
    return { status: 'failed', phase: 'coding', error: 'mock failure' };
  } });
  assert.deepEqual(seen, [true]);
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0].status, 'failed');
});
