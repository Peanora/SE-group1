import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgenticAcceptance } from '../lib/agentic/acceptance.mjs';
import { normalizeDesignReviewOutput } from '../lib/agentic/design-review.mjs';
import { enforceMandatoryMatrixGate } from '../lib/agentic/acceptance/matrix-gap.mjs';
import { recoveryDecision } from '../lib/agentic/workflow/recovery.mjs';
import { normalizeSeatIssues, isIndependentFinding } from '../lib/agentic/review/issues.mjs';
import { diagnoseFailedHttpCase } from '../lib/agentic/acceptance/request-diagnostics.mjs';
import { buildR3BorrowingDeskMatrixFixture } from './fixtures/complex-delivery-fixtures.mjs';

const hash = s => createHash('sha256').update(s).digest('hex');
const llm = { async chat() { return { content: '{"verdict":"pass","summary":"ok","issues":[]}', receipt: { model: 'stub' } }; } };

function readback(name, token, path = '/items') {
  return `test('${name}', async () => {
    const write = await requestJson('/items',{method:'POST',body:{item:'book'},headers:{Authorization:'fixture-initial'}});
    assert.equal(write.status,201);
    const read = await requestJson('${path}',{headers:${JSON.stringify(token ? { Authorization: token } : {})}});
    assert.equal(read.status,200);
  });`;
}

async function startRuntime() {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(req.method === 'POST' ? 201 : 401, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    async stop() {
      await new Promise(resolve => server.close(resolve));
      return { status: 'stopped', terminationConfirmed: true, sourceUnchanged: true };
    },
  };
}

async function options(t, script) {
  const rootDir = await mkdtemp(join(tmpdir(), 'tf-routing-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const httpTestCode = `import test from 'node:test';
import assert from 'node:assert/strict';
import {requestJson} from './harness.mjs';
${script}`;
  return {
    llm, rootDir, requirements: '登录后创建并回读记录，公开目录允许匿名浏览', runBrowser: false,
    candidateCommit: 'f'.repeat(40), startRuntime,
    candidateFiles: [{ path: 'src/app.mjs', content: 'export const app = 1;\n' }, { path: 'public/index.html', content: '<html>OK</html>' }],
    previousScripts: { httpTestCode, httpHash: hash(httpTestCode), browserTestCode: '', browserHash: hash('') },
    onProgress({ round }) { assert.ok(!(round > 1), 'a hold must not trigger new test authoring'); },
  };
}

test('mixed missing identity and rejected active identity stay separate even with an empty reviewer issue list', async t => {
  const input = await options(t, [readback('[TM-001] missing'), readback('[TM-002] rejected', 'fixture-initial')].join('\n'));
  const out = await runAgenticAcceptance({ ...input, maxTestRounds: 1 });
  assert.equal(out.routing, 'rework_code');
  assert.equal(out.review.blockingVerificationGaps.length, 1);
  assert.equal(out.review.blockingCodeDefects.length, 1);
  assert.equal(out.review.blockingCodeDefects[0].caseName, '[TM-002] rejected');
  assert.equal(out.review.blockingCodeDefects[0].stepIndex, 1);
  assert.doesNotMatch(JSON.stringify(out.execution.http.cases), /fixture-initial/);
});

test('a changed auth header has no matching accepted session and stops for diagnosis in round one', async t => {
  const out = await runAgenticAcceptance(await options(t, readback('[TM-003] changed', 'fixture-other')));
  assert.equal(out.routing, 'needs_triage');
  assert.equal(out.execution.http.cases[0].requestLog[1].authConfirmed, false);
  assert.doesNotMatch(JSON.stringify(out.review.triageSummary), /fixture-other|fixture-initial/);
});

test('explicit anonymous access contract outranks the previous authenticated write', async t => {
  const input = await options(t, readback('[TM-004] list', null, '/catalog'));
  const out = await runAgenticAcceptance({ ...input, crossModuleContract: { publicRoutes: ['GET /catalog'] } });
  assert.equal(out.routing, 'rework_code');
  assert.equal(out.review.blockingCodeDefects[0].key, 'public_route_rejected');
});

test('a protected read failing before any write is a setup gap, an unknown route is left for diagnosis', () => {
  const entry = { name: 'read', requestLog: [{ method: 'GET', path: '/records/:id', hasAuth: false, status: 401 }] };
  const failure = { message: '401 !== 200' };
  assert.equal(diagnoseFailedHttpCase(entry, failure, { protectedRoutes: ['GET /records/:id'] }).ownership, 'verification');
  assert.equal(diagnoseFailedHttpCase(entry, failure).ownership, 'needs_triage');
});

test('the independent issue parser retains contract, environment and unknown findings', () => {
  for (const category of ['contract_conflict', 'environment_fault', 'needs_triage']) {
    const issue = { title: '请查证', category, severity: 'blocking', caseName: 'check', stepIndex: 2 };
    assert.ok(isIndependentFinding(issue));
    const [normalized] = normalizeSeatIssues([issue]);
    assert.equal(normalized.category, category);
    assert.equal(normalized.stepIndex, 2);
    assert.equal(normalized.caseName, issue.caseName);
  }
});

test('environment and unknown failures return their hold routes before test regeneration', async t => {
  for (const [routing, message] of [['hold_environment', 'connect ECONNREFUSED 127.0.0.1'], ['needs_triage', 'no business response observed']]) {
    const input = await options(t, readback('check'));
    const http = { ok: false, passed: 0, failed: 1, failures: [{ name: 'check', message }], cases: [{ name: 'check', passed: false, requestLog: [] }] };
    const execution = { allPassed: false, http, browserSuite: { ok: true, skipped: true, passed: 0, failed: 0, cases: [], failures: [] }, processes: [] };
    const out = await runAgenticAcceptance({ ...input, resumeStage: { nodeId: 'e2e_test', execution, scripts: input.previousScripts } });
    assert.equal(out.routing, routing);
  }
});

test('missing browser channel goes back to design, missing execution alone goes to verification', () => {
  const { nfrRealClickRequirement, candidateCommit, sourceHash } = buildR3BorrowingDeskMatrixFixture();
  const spec = { requirements: [{ id: 'REQ-001', title: '取消预约' }], nonFunctionalRequirements: [nfrRealClickRequirement], uiFlows: ['点击取消'] };
  const taskPlan = { tasks: [{ id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] }] };
  const row = { id: 'TM-007', reqId: 'NFR-007', viewport: 'api', inputType: 'positive', scenario: '接口取消预约', expectedResult: '取消成功' };
  for (const withDesktop of [false, true]) {
    const testMatrix = [row, { ...row, id: 'TM-001', reqId: 'REQ-001' }];
    if (withDesktop) testMatrix.push({ ...row, id: 'TM-008', viewport: 'desktop', scenario: '点击取消预约按钮' });
    const design = normalizeDesignReviewOutput({ verdict: 'pass', testPlan: { testMatrix } }, { spec, taskPlan });
    assert.equal(design.verdict, withDesktop ? 'pass' : 'revise');
    const cases = testMatrix.filter(r => r.viewport === 'api').map(r => ({
      name: '[' + r.reqId + '][' + r.id + '] 取消预约', passed: true, recordedRequests: 1, requestLog: [{ method: 'DELETE', path: '/bookings/1', status: 200 }],
    }));
    const http = { ok: true, passed: cases.length, failed: 0, failures: [], cases };
    const execution = { allPassed: true, http, browserSuite: { ok: true, passed: 0, failed: 0, cases: [], failures: [] } };
    const review = { complete: true, routing: 'accepted', verdict: 'pass', issues: [], advisories: [], seats: [] };
    const opts = { spec, testPlan: design.testPlan, candidateCommit, sourceHash, runBrowser: true };
    const result = enforceMandatoryMatrixGate({ review, opts, sourceHash, execution, attempt: 1, round: 1 });
    assert.equal(result.routing, withDesktop ? 'reverify_same_candidate' : 'revise_test_plan');
    if (!withDesktop) assert.equal(recoveryDecision({ attemptNumber: 1, limits: {} }, { review: result, routing: result.routing }, 'gap', 1).action, 'hold_plan');
  }
});
