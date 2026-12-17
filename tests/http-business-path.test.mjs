import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPmPlanSystemPrompt } from '../lib/agentic/prompts/planning.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { resolveProjectProfile } from '../lib/stacks/registry.mjs';
import { runDesignReviewGate, normalizeDesignReviewOutput } from '../lib/agentic/design-review.mjs';
import { runAgenticAcceptance } from '../lib/agentic/acceptance.mjs';
import { specNode } from '../lib/agentic/nodes/spec.mjs';
import { sealAgenticDeliveryArchive, verifyAgenticDeliveryArchive } from '../lib/agentic/delivery/archive.mjs';
import { CONTRACT_ARCHIVE_PATH, verifyMultiStackDeliveryArchive } from '../lib/agentic/delivery/multi-stack-archive.mjs';
import { startDockerHttpRuntime } from '../lib/runtime/docker-runtime.mjs';
import { freezeExecution, verifyExecution, rewindCheckpoint } from '../lib/agentic/delivery/checkpoint.mjs';
import { buildR6MultiStackHealthVsBusinessFixture } from './fixtures/complex-delivery-fixtures.mjs';

const fixture = buildR6MultiStackHealthVsBusinessFixture();
const { spec, candidateCommit, businessCases } = fixture;
const testPlan = { ...fixture.testPlan, businessCases };
const appProfile = fixture.stacks[0];
const stackProfile = resolveProjectProfile(appProfile);
const candidateFiles = [{ path: 'src/app.js', content: 'export const app = 1;\n' }];
const requirements = '创建、查询和取消预约';
const reply = { verdict: 'pass', testPlan, issues: [], summary: 'ok' };
const llm = { async chat() { return { content: JSON.stringify(reply), receipt: { model: 'stub' } }; } };

function setup(t) {
  return mkdtemp(join(tmpdir(), 'tf-biz-')).then(rootDir => {
    t.after(() => rm(rootDir, { recursive: true, force: true }));
    return { spec, candidateCommit, requirements, rootDir, stackProfile, llm, candidateFiles, testPlan, startRuntime };
  });
}

async function startRuntime() {
  const records = [];
  return {
    async request({ method, body }) {
      if (method === 'POST') { records.push(body); return { status: 201, body: '{}' }; }
      if (method === 'DELETE') { records.pop(); return { status: 204, body: '' }; }
      return { status: 200, body: JSON.stringify(records) };
    },
    async stop() {},
  };
}

test('API design gate retains frozen cases and tests them via normal acceptance and replay', async t => {
  const input = await setup(t);
  const tasks = [{ id: 'TASK-001', requirementIds: spec.requirements.map(r => r.id), writePaths: ['src/app.js'] }];
  const design = await runDesignReviewGate({ ...input, taskPlan: { tasks } });
  assert.equal(design.verdict, 'pass');
  assert.equal(design.testPlan.businessCases?.length, 3);
  assert.ok(design.frozenContract?.contractHash);
  const out = await runAgenticAcceptance({ ...input, testPlan: design.testPlan });
  assert.equal(out.status, 'passed');
  assert.equal(out.execution.http.businessVerified, 3);
  const check = async contract => {
    const content = JSON.stringify(contract);
    return verifyMultiStackDeliveryArchive({
      entries: new Map([[CONTRACT_ARCHIVE_PATH, { content }], [candidateFiles[0].path, candidateFiles[0]]]),
      manifest: { appProfile, candidateCommit, sourceHash: out.sourceHash, contractHash: createHash('sha256').update(content).digest('hex') },
      outputDir: input.rootDir, isPlatformDeliveryFile: p => p === CONTRACT_ARCHIVE_PATH, startRuntime, startedAt: Date.now(),
    });
  };
  const contract = JSON.parse(out.scripts.contractScriptCode);
  assert.equal((await check(contract)).status, 'checks_passed');
  assert.equal((await check({ ...contract, businessCases: [] })).status, 'checks_failed');
  assert.equal((await check({ ...contract, businessCases: businessCases.slice(0, 1) })).status, 'checks_failed');
  assert.equal((await check({ engine: 'http-process' })).status, 'checks_failed');
});

test('a checked HTTP result can resume release, but an invalid contract or insufficient evidence cannot', async t => {
  const input = await setup(t);
  const acceptance = await runAgenticAcceptance(input);
  const lastCoding = { status: 'completed', files: candidateFiles, candidateCommit, sourceHash: acceptance.sourceHash };
  const freeze = stage => freezeExecution({ stackProfile, lastCoding, attemptNumber: 1, acceptanceStage: { ...stage, nodeId: 'review' } });
  const saved = freeze(acceptance);
  const cp = { greenfieldSnapshot: { execution: saved, appProfile: saved.appProfile } };
  verifyExecution(saved);
  assert.equal(rewindCheckpoint(cp, 'release').greenfieldSnapshot.execution.stage.routing, 'accepted');
  const changed = structuredClone(acceptance);
  changed.scripts.contractScriptCode = '{}';
  assert.throws(() => verifyExecution(freeze(changed)), { status: 409 });
  const missing = structuredClone(acceptance);
  missing.execution.http.cases.pop();
  assert.throws(() => verifyExecution(freeze(missing)), { status: 409 });
  const stale = structuredClone(acceptance);
  stale.execution.http.sourceHash = 'a'.repeat(64);
  assert.throws(() => verifyExecution(freeze(stale)), { status: 409 });
});

test('a partial plan or status-only write cannot satisfy the HTTP business contract', async t => {
  const input = await setup(t);
  for (const cases of [
    businessCases.slice(0, 1),
    businessCases.map(({ readback, expectContains, ...rest }) => rest),
    businessCases.map(c => c.readback ? { ...c, readback: { method: 'GET', path: '/bookings', expectedStatus: 200 } } : c),
  ]) {
    const out = await runAgenticAcceptance({ ...input, testPlan: { ...testPlan, businessCases: cases } });
    assert.equal(out.status, 'failed');
    assert.equal(out.routing, 'revise_test_plan');
    assert.equal(out.execution.http.businessVerified, 0);
  }
});

test('invalid routes and private headers are not preserved in replay contracts', () => {
  const cases = [ { ...businessCases[0], path: '//invalid.example/test' }, { ...businessCases[1], headers: { Cookie: 'private-cookie' } } ];
  const plan = normalizeDesignReviewOutput({ ...reply, testPlan: { ...testPlan, businessCases: cases } }, { spec, stackProfile });
  assert.equal(plan.verdict, 'revise');
  assert.doesNotMatch(JSON.stringify(plan), /private-cookie|invalid\.example/);
});

test('fast API specification freezes the acceptance plan without another author and replays an actual sealed ZIP', async t => {
  const input = await setup(t);
  const calls = [];
  const ctx = {
    stackProfile, template: 'fast', runDesignReview: false, effectiveRequirements: requirements,
    tracer: { startNode() {}, log() {}, recordPrompt() {}, finishNode() {}, snapshot: () => ({}), listArtifacts: () => [],
      registerArtifact: ({ content }) => ({ sha256: createHash('sha256').update(content).digest('hex') }) },
    onProgress() {}, needsHumanGate: () => false,
    guardedLlm: () => ({ async chat({ purpose, messages }) {
      calls.push(purpose);
      assert.match(messages[0].content, /businessCases/);
      assert.doesNotMatch(messages[0].content, /include concrete desktop interactions/);
      return { content: JSON.stringify({ ...spec, testPlan }), receipt: { model: 'stub' } };
    } }),
  };
  await specNode.run(ctx);
  assert.deepEqual(calls, ['design_spec']);
  assert.equal(ctx.specResult.httpTestPlan.businessCases.length, 3);
  assert.match(ctx.specResult.testPlanMarkdown, /BIZ-001.*TM-001.*POST \/bookings.*GET \/bookings/u);
  assert.doesNotMatch(ctx.specResult.testPlanMarkdown, /memberA|slot-1|Desktop Edge/u);
  const result = await runAgenticAcceptance({ ...input, spec: ctx.specResult.spec, testPlan: ctx.specResult.httpTestPlan });
  assert.equal(result.status, 'passed');
  const seal = acceptance => sealAgenticDeliveryArchive({
    projectId: 'p-test', runId: 'run-test', appProfile, requirements, candidateCommit, files: candidateFiles,
    acceptance, spec: ctx.specResult.spec, testPlan: ctx.specResult.httpTestPlan,
  });
  const sealed = await seal(result);
  const replay = await verifyAgenticDeliveryArchive({
    zipBytes: sealed.zipBytes, expectedSha256: sealed.sha256, outputDir: input.rootDir, startRuntime, runBrowser: false,
  });
  assert.equal(replay.status, 'checks_passed');
  assert.equal(replay.http.businessVerified, 3);
  const badScripts = { ...result.scripts, contractScriptCode: '{"engine":"http-process","businessCases":[]}' };
  await assert.rejects(seal({ ...result, scripts: badScripts }), /contract|契约|业务/iu);
});

test('contract validation ties positive operations to real routes and persisted entity evidence', async t => {
  const input = await setup(t);
  const weak = [
    { ...businessCases[0], path: '/unrelated' },
    { ...businessCases[0], expectedStatus: 404 },
    { ...businessCases[0], readback: { ...businessCases[0].readback, expectContains: 'ok' } },
    { ...businessCases[0], readback: { ...businessCases[0].readback, expectContains: '{}' } },
    { ...businessCases[0], path: '/api/%68ealthz' },
  ];
  for (const first of weak) {
    const out = await runAgenticAcceptance({ ...input, testPlan: { ...testPlan, businessCases: [first, ...businessCases.slice(1)] } });
    assert.equal(out.routing, 'revise_test_plan');
    assert.equal(out.execution.http.businessVerified, 0);
  }
});

test('stale records and deletion of a record that never existed cannot demonstrate successful mutation', async t => {
  const input = await setup(t);
  for (const stale of [false, true]) {
    const startStaticRuntime = async () => ({
      async request({ method }) {
        if (method === 'POST') return { status: 201, body: '{}' };
        if (method === 'DELETE') return { status: 204, body: '' };
        return { status: 200, body: stale ? '[{"slotId":"slot-1"}]' : '[]' };
      },
      async stop() {},
    });
    const out = await runAgenticAcceptance({ ...input, startRuntime: startStaticRuntime });
    const cases = out.execution.http.cases.filter(item => item.evidencePurpose === 'business');
    assert.equal(cases[0].passed, false);
    assert.equal(cases[2].passed, false);
    assert.equal(out.execution.http.businessVerified, stale ? 1 : 0);
  }
});

function updatePlan(method, repeat = false) {
  const action = { ...businessCases[0], method, expectedStatus: 200 };
  const sequence = repeat ? [action, { ...action, id: 'repeat', name: '重复同一写入' }] : [action];
  const row = { ...testPlan.testMatrix[0], scenario: method + ' /bookings 更新预约', expectedResult: '200 并回读新值' };
  return {
    spec: { ...spec, requirements: spec.requirements.slice(0, 1), apiRoutes: [method + ' /bookings', 'GET /bookings'] },
    testPlan: { testMatrix: [row], businessCases: sequence },
  };
}

function updateRuntime(stale, writes) {
  return async () => {
    let value = stale ? 'slot-1' : 'slot-old';
    return {
      async request({ method, body }) {
        if (method === 'GET') return { status: 200, body: { slotId: value } };
        writes.push(method);
        value = body.slotId;
        return { status: 200, body: {} };
      },
      async stop() {},
    };
  };
}

test('200 writes cannot use a pre-existing value as evidence or assign the missing precondition to Dev', async t => {
  const input = await setup(t);
  for (const method of ['POST', 'PATCH', 'PUT']) {
    const writes = [];
    const out = await runAgenticAcceptance({ ...input, ...updatePlan(method), startRuntime: updateRuntime(true, writes) });
    assert.equal(out.status, 'failed');
    assert.equal(out.execution.http.businessVerified, 0);
    assert.equal(out.review.blockingCodeDefects.length, 0);
    assert.equal(out.review.triageSummary.caseDiagnostics[0].reasonCode, 'ambiguous_write_baseline');
    assert.deepEqual(writes, []);
  }
});

test('200 updates and a repeated idempotent write both execute against a proven baseline', async t => {
  const input = await setup(t);
  const writes = [];
  const out = await runAgenticAcceptance({ ...input, ...updatePlan('PUT', true), startRuntime: updateRuntime(false, writes) });
  assert.equal(out.status, 'passed');
  assert.equal(out.execution.http.businessVerified, 2);
  assert.deepEqual(writes, ['PUT', 'PUT']);
  assert.deepEqual(out.execution.http.cases.at(-1).requestLog.map(s => s.phase), ['setup', 'action', 'readback']);
});

test('embedded private token fields and unrelated duplicate matrix links are refused before replay', () => {
  for (const extra of [
    { body: { ...businessCases[0].body, nested: [{ accessToken: 'private-marker' }] } },
    { body: '{"slotId":"slot-1","api_key":"private-marker"}' },
    { matrixIds: ['TM-001', 'TM-002'], reqIds: ['REQ-001', 'REQ-002'] },
  ]) {
    const cases = [{ ...businessCases[0], ...extra }, ...businessCases.slice(1)];
    const plan = normalizeDesignReviewOutput({ ...reply, testPlan: { ...testPlan, businessCases: cases } }, { spec, stackProfile });
    assert.equal(plan.verdict, 'revise');
    assert.doesNotMatch(JSON.stringify(plan), /private-marker/u);
  }
});

test('an unavailable runtime returns an environment hold and frozen candidate without starting a code fix', async t => {
  const input = await setup(t);
  const unavailable = async () => { throw new Error('Docker runtime unavailable'); };
  const out = await runAgenticAcceptance({ ...input, startRuntime: unavailable });
  assert.equal(out.routing, 'hold_environment');
  assert.equal(out.review.blockingCodeDefects.length, 0);
  assert.equal(out.execution.http.readinessOk, false);
});

test('JSON entity checks distinguish slot-1 from slot-10 and ignore marker text in object keys', async t => {
  const input = await setup(t);
  const similar = async () => {
    let created = false;
    return {
      async request({ method }) {
        if (method === 'POST') { created = true; return { status: 201, body: '{}' }; }
        if (method === 'DELETE') { created = false; return { status: 204, body: '' }; }
        return { status: 200, body: created ? '[{"slotId":"slot-10","slot-1":"different"}]' : '[]' };
      },
      async stop() {},
    };
  };
  const out = await runAgenticAcceptance({ ...input, startRuntime: similar });
  assert.equal(out.execution.http.businessVerified, 0);
  assert.equal(out.status, 'failed');
});

test('an unconfirmed stop holds the candidate, and replay refuses the same runtime', async t => {
  const input = await setup(t);
  const accepted = await runAgenticAcceptance(input);
  const archive = await sealAgenticDeliveryArchive({
    ...input, projectId: 'p-stop', runId: 'run-stop', appProfile, files: candidateFiles, acceptance: accepted,
  });
  for (const stop of [async () => { throw new Error('stop failed'); }, async () => ({ terminationConfirmed: false })]) {
    const badRuntime = async () => ({ ...await startRuntime(), stop });
    const failed = await runAgenticAcceptance({ ...input, startRuntime: badRuntime });
    assert.equal(failed.execution.terminationConfirmed, false);
    assert.equal(failed.execution.http.businessVerified, 3);
    assert.equal(failed.routing, 'hold_environment');
    const replay = await verifyAgenticDeliveryArchive({
      zipBytes: archive.zipBytes, expectedSha256: archive.sha256, outputDir: input.rootDir, startRuntime: badRuntime, runBrowser: false,
    });
    assert.equal(replay.status, 'checks_failed');
    assert.equal(replay.terminationConfirmed, false);
  }
});

test('acceptance compares the actual workspace hash after stopping the HTTP process', async t => {
  const input = await setup(t);
  const modifiesSource = async ({ workspace }) => ({
    ...await startRuntime(),
    async stop() { await writeFile(join(workspace, candidateFiles[0].path), 'export const app = 2;\n'); },
  });
  const result = await runAgenticAcceptance({ ...input, startRuntime: modifiesSource });
  assert.equal(result.execution.sourceUnchanged, false);
  assert.equal(result.execution.allPassed, false);
  assert.notEqual(result.routing, 'accepted');
  assert.equal(result.execution.http.businessVerified, 3);
});

test('frozen HTTP scripts must match the reviewed digest and cannot lose matrix links at seal time', async t => {
  const input = await setup(t);
  const accepted = await runAgenticAcceptance(input);
  const contract = JSON.parse(accepted.scripts.contractScriptCode);
  const seal = scripts => sealAgenticDeliveryArchive({
    ...input, projectId: 'p-bind', runId: 'r-bind', appProfile, files: candidateFiles, acceptance: { ...accepted, scripts },
  });
  const changed = JSON.stringify({ ...contract, healthPath: '/another-path' });
  await assert.rejects(seal({ ...accepted.scripts, contractScriptCode: changed }), /contract|契约/iu);
  const weakened = JSON.stringify({ ...contract, requiredRows: [], requirementIds: [] });
  await assert.rejects(seal({ ...accepted.scripts, contractScriptCode: weakened, contractHash: createHash('sha256').update(weakened).digest('hex') }), /contract|契约|矩阵/iu);
});

test('Docker HTTP adapter preserves a failed cleanup result even when stopped twice', async t => {
  const { rootDir } = await setup(t);
  let removals = 0;
  const runtime = await startDockerHttpRuntime({
    workspace: rootDir, stack: stackProfile.stack, imageTag: 'fixture:local', timeoutMs: 2000,
    runCmd: async (_, args) => {
      if (args[0] === 'rm') { removals++; return { exitCode: 1, stderr: 'fixture stop failure' }; }
      return { exitCode: 0, stdout: args[0] === 'port' ? '127.0.0.1:36789\n' : '', stderr: '' };
    },
    fetchImpl: async () => new Response('ok', { status: 200 }),
  });
  const receipts = await Promise.all([runtime.stop(), runtime.stop()]);
  assert.equal(removals, 1);
  assert.equal(receipts.every(r => r.terminationConfirmed === false), true);
});

test('service plans use the selected runtime and never demand legacy web entry files', () => {
  for (const codingMode of ['single_dev', 'layered']) {
    const prompt = buildPmPlanSystemPrompt({ codingMode, tier: 'complex' }, stackProfile);
    assert.doesNotMatch(prompt, /public\/index\.html|tests\/app\.test\.mjs|Parallel Frontend Feature Modules/u);
    assert.match(prompt, /sharedEntities/u);
  }
});

test('HTTP adapter serializes JSON bodies on the wire without changing text or binary payloads', async t => {
  const { rootDir } = await setup(t);
  const observed = [];
  const runtime = await startDockerHttpRuntime({
    workspace: rootDir, stack: stackProfile.stack, imageTag: 'fixture:local', timeoutMs: 2000,
    runCmd: async (_, args) => ({ exitCode: 0, stdout: args[0] === 'port' ? '127.0.0.1:36789\n' : '', stderr: '' }),
    fetchImpl: async (url, init) => {
      const req = new Request(url, init);
      if (req.method === 'POST') observed.push([req.headers.get('content-type'), await req.text()]);
      return new Response('ok', { status: 200 });
    },
  });
  t.after(() => runtime.stop());
  for (const body of [{ id: 1 }, 'text', Buffer.from('binary')]) {
    await runtime.request({ method: 'POST', path: '/items', body });
  }
  assert.deepEqual(observed[0], ['application/json', '{"id":1}']);
  assert.equal(observed[1][1], 'text');
  assert.equal(observed[2][1], 'binary');
});
