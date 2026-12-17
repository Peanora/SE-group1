import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { resolveProjectProfile } from '../lib/stacks/registry.mjs';
import { runMultiStackAcceptance } from '../lib/agentic/acceptance/multi-stack-acceptance.mjs';
import {
  CONTRACT_ARCHIVE_PATH,
  verifyMultiStackDeliveryArchive,
} from '../lib/agentic/delivery/multi-stack-archive.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';
import {
  collectLatestCandidateCases,
  evaluateRequirementMatrixRows,
  isReadinessProbeCase,
} from '../lib/agentic/reports/matrix-verification.mjs';
import { buildR6MultiStackHealthVsBusinessFixture } from './fixtures/complex-delivery-fixtures.mjs';

const hash = value => createHash('sha256').update(String(value || '')).digest('hex');

function stubReviewLlm() {
  return {
    async chat() {
      return {
        content: JSON.stringify({
          verdict: 'pass',
          summary: 'ok',
          issues: [],
        }),
        receipt: { model: 'stub', inputTokens: 10, outputTokens: 10 },
      };
    },
  };
}

function minimalFilesForStack(stackId) {
  if (stackId === 'node-express-api') return [{ path: 'package.json', content: '{"name":"booking-api"}\n' }, { path: 'src/app.js', content: 'export const ok = true;\n' }];
  if (stackId === 'python-fastapi-api') return [{ path: 'requirements.txt', content: 'fastapi\n' }, { path: 'src/main.py', content: 'app = object()\n' }];
  if (stackId === 'go-gin-api') return [{ path: 'src/main.go', content: 'package main\nfunc main() {}\n' }];
  return [{ path: 'pom.xml', content: '<project/>\n' }, { path: 'src/Main.java', content: 'class Main {}\n' }];
}

function handleRealBusinessRequest(store, nextIdRef, verb, reqPath, body) {
  if (verb === 'POST' && reqPath === '/bookings') {
    const id = String(nextIdRef.val++);
    store.set(id, { id, ...(body || {}) });
    return { status: 201, body: JSON.stringify(store.get(id)) };
  }
  if (verb === 'GET' && reqPath === '/bookings') {
    return { status: 200, body: JSON.stringify([...store.values()]) };
  }
  if (verb === 'DELETE' && reqPath.startsWith('/bookings/')) {
    store.delete(reqPath.split('/').at(-1));
    return { status: 204, body: '' };
  }
  return { status: 404, body: '{}' };
}

function handleFakePersistRequest(verb, reqPath) {
  if (verb === 'POST' && reqPath === '/bookings') return { status: 201, body: '{"id":1}' };
  if (verb === 'GET' && reqPath === '/bookings') return { status: 200, body: '[]' };
  if (verb === 'DELETE') return { status: 204, body: '' };
  return { status: 200, body: '{}' };
}

function createMockRuntime(mode) {
  const store = new Map();
  const nextIdRef = { val: 1 };
  return async () => ({
    async request({ method, path: reqPath, body }) {
      const verb = String(method || 'GET').toUpperCase();
      if (reqPath === '/healthz') {
        return { status: mode === 'health_503' ? 503 : 200, body: mode === 'health_503' ? '{"ok":false}' : '{"ok":true}' };
      }
      if (mode === 'business_404') return { status: 404, body: '{"error":"not found"}' };
      if (mode === 'fake_200_no_persist') return handleFakePersistRequest(verb, reqPath);
      if (mode === 'real_business') return handleRealBusinessRequest(store, nextIdRef, verb, reqPath, body);
      return { status: 404, body: '{}' };
    },
    async stop() {},
  });
}

function countVerifiedMatrixRows(fixture, httpSuite) {
  const evidence = collectLatestCandidateCases([{
    candidateCommit: fixture.candidateCommit,
    sourceHash: fixture.sourceHash,
    http: { ...httpSuite, candidateCommit: fixture.candidateCommit, sourceHash: fixture.sourceHash },
    browser: { skipped: true, cases: [] },
  }], { candidateCommit: fixture.candidateCommit, sourceHash: fixture.sourceHash });

  let verified = 0;
  for (const req of fixture.spec.requirements) {
    const rows = fixture.testPlan.testMatrix.filter(r => r.reqId === req.id);
    verified += evaluateRequirementMatrixRows(req.id, rows, evidence).verifiedMatrixIds.length;
  }
  return verified;
}

test('R6: health 200 with all business endpoints 404 yields 0/3 business verified across all 4 API stacks', async () => {
  const fixture = buildR6MultiStackHealthVsBusinessFixture();
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-r6-'));
  try {
    for (const appProfile of fixture.stacks) {
      const stackProfile = resolveProjectProfile(appProfile);
      const files = minimalFilesForStack(appProfile.stackId);
      // Case A: no business cases supplied — healthcheck alone MUST NOT verify any REQ
      const noBizResult = await runMultiStackAcceptance({
        llm: stubReviewLlm(),
        requirements: '预约纯 API 服务',
        spec: fixture.spec,
        testPlan: fixture.testPlan,
        candidateFiles: files,
        candidateCommit: fixture.candidateCommit,
        rootDir,
        stackProfile,
        startRuntime: createMockRuntime('business_404'),
      });
      assert.equal(noBizResult.execution.http.readinessOk, true);
      assert.equal(noBizResult.execution.http.ok, false);
      assert.equal(noBizResult.execution.http.businessVerificationMissing, true);
      assert.equal(isReadinessProbeCase(noBizResult.execution.http.cases[0]), true);
      assert.equal(countVerifiedMatrixRows(fixture, noBizResult.execution.http), 0);

      // Case B: frozen business cases supplied against 404 endpoints — 0/3 verified
      const biz404Result = await runMultiStackAcceptance({
        llm: stubReviewLlm(),
        requirements: '预约纯 API 服务',
        spec: fixture.spec,
        testPlan: fixture.testPlan,
        businessCases: fixture.businessCases,
        candidateFiles: files,
        candidateCommit: fixture.candidateCommit,
        rootDir,
        stackProfile,
        startRuntime: createMockRuntime('business_404'),
      });
      assert.equal(biz404Result.execution.http.ok, false);
      assert.equal(biz404Result.execution.http.businessVerified, 0);
      assert.equal(countVerifiedMatrixRows(fixture, biz404Result.execution.http), 0);
    }
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('R6: fake 200/201 without persistence fails readback; health 503 reports unavailable; real CRUD passes 3/3 and archive replay', async () => {
  const fixture = buildR6MultiStackHealthVsBusinessFixture();
  const stackProfile = resolveProjectProfile(fixture.stacks[0]);
  const files = minimalFilesForStack(stackProfile.stackId);
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-r6-modes-'));
  try {
    // Fake 201/200 that never persists data -> readback fails
    const fakePersist = await runMultiStackAcceptance({
      llm: stubReviewLlm(),
      requirements: '预约纯 API 服务',
      spec: fixture.spec,
      testPlan: fixture.testPlan,
      businessCases: fixture.businessCases,
      candidateFiles: files,
      candidateCommit: fixture.candidateCommit,
      rootDir,
      stackProfile,
      startRuntime: createMockRuntime('fake_200_no_persist'),
    });
    assert.equal(fakePersist.execution.http.ok, false);
    assert.ok(countVerifiedMatrixRows(fixture, fakePersist.execution.http) < 3);

    // Health 503 -> explicitly unavailable
    const health503 = await runMultiStackAcceptance({
      llm: stubReviewLlm(),
      requirements: '预约纯 API 服务',
      spec: fixture.spec,
      testPlan: fixture.testPlan,
      businessCases: fixture.businessCases,
      candidateFiles: files,
      candidateCommit: fixture.candidateCommit,
      rootDir,
      stackProfile,
      startRuntime: createMockRuntime('health_503'),
    });
    assert.equal(health503.execution.http.ok, false);
    assert.equal(health503.execution.http.readinessOk, false);
    assert.match(health503.execution.http.failures[0].message, /不可用|503/u);

    // Real stateful CRUD -> 3/3 verified
    const realOk = await runMultiStackAcceptance({
      llm: stubReviewLlm(),
      requirements: '预约纯 API 服务',
      spec: fixture.spec,
      testPlan: fixture.testPlan,
      businessCases: fixture.businessCases,
      candidateFiles: files,
      candidateCommit: fixture.candidateCommit,
      rootDir,
      stackProfile,
      startRuntime: createMockRuntime('real_business'),
    });
    assert.equal(realOk.execution.http.ok, true);
    assert.equal(realOk.execution.http.businessVerified, 3);
    assert.equal(countVerifiedMatrixRows(fixture, realOk.execution.http), 3);

    // Archive replay must also replay businessCases (pass on real_business, fail on business_404 & fake_200_no_persist)
    const contractText = realOk.scripts.contractScriptCode;
    const sourceHash = computeSourceHash(files, stackProfile.filePolicy);
    const entries = new Map([
      ...files.map(f => [f.path, { content: f.content }]),
      [CONTRACT_ARCHIVE_PATH, { content: contractText }],
    ]);
    const manifest = {
      appProfile: fixture.stacks[0],
      candidateCommit: fixture.candidateCommit,
      sourceHash,
      contractHash: hash(contractText),
      policyHash: 'policy-test',
    };
    const isDeliveryFile = name => name.startsWith('delivery/');

    const replayPass = await verifyMultiStackDeliveryArchive({
      entries, archiveHash: 'zip-hash', manifest, outputDir: rootDir,
      isPlatformDeliveryFile: isDeliveryFile, startRuntime: createMockRuntime('real_business'),
      policyHash: 'policy-test', startedAt: Date.now(),
    });
    assert.equal(replayPass.status, 'checks_passed');
    assert.equal(replayPass.http.businessVerified, 3);

    const replayFail404 = await verifyMultiStackDeliveryArchive({
      entries, archiveHash: 'zip-hash', manifest, outputDir: rootDir,
      isPlatformDeliveryFile: isDeliveryFile, startRuntime: createMockRuntime('business_404'),
      policyHash: 'policy-test', startedAt: Date.now(),
    });
    assert.equal(replayFail404.status, 'checks_failed');
    assert.equal(replayFail404.http.businessVerified, 0);

    const replayFailFakePersist = await verifyMultiStackDeliveryArchive({
      entries, archiveHash: 'zip-hash', manifest, outputDir: rootDir,
      isPlatformDeliveryFile: isDeliveryFile, startRuntime: createMockRuntime('fake_200_no_persist'),
      policyHash: 'policy-test', startedAt: Date.now(),
    });
    assert.equal(replayFailFakePersist.status, 'checks_failed');
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
