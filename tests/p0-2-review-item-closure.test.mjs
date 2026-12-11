import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { clearSnapshotFromNode } from '../lib/agentic/delivery/iteration.mjs';
import { resolveReviewItemScope } from '../lib/agentic/nodes/rework-targets.mjs';
import { normalizeSpec } from '../lib/agentic/planning.mjs';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { buildValidCodingChecklist, buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

const SOURCE = 'src/app.mjs';
const PAGE = 'public/index.html';
const HTML = '<!doctype html><html lang="en"><title>Review closure</title><main>Ready</main></html>';
const REQUIREMENTS = 'GET /api/a returns usable alpha. GET /api/b returns usable beta. GET /api/gap returns ready.';
const A = '[REQ-001][TC-001] alpha contract';
const B = '[REQ-002][TC-002] beta contract';
const GAP = '[REQ-003][TC-003] ready contract';
const cases = [A, B, GAP].map((name, index) => ({
  name, id: `TC-00${index + 1}`, reqIds: [`REQ-00${index + 1}`], layer: 'api',
  expectedResult: ['alpha', 'beta', 'ready'][index],
}));

function app(alpha, beta) {
  return [
    'export function createApp() {',
    '  return { handle(url) {',
    `    if (url === "/api/a") return { value: "${alpha}" };`,
    `    if (url === "/api/b") return { value: "${beta}" };`,
    '    return { value: "ready" };',
    '  } };',
    '}',
  ].join('\n');
}

function acceptanceCase(name, route, expected) {
  return [
    `test(${JSON.stringify(name)}, async () => {`,
    `  const result = await requestJson("/api/${route}");`,
    `  assert.strictEqual(result.json.value, "${expected}");`,
    '});',
  ].join('\n');
}

function script(mode) {
  return [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { requestJson } from "./harness.mjs";',
    acceptanceCase(A, 'a', 'alpha'),
    acceptanceCase(B, 'b', 'beta'),
    ...(mode === 'ambiguous' ? [acceptanceCase(B, 'b', 'beta')] : []),
    acceptanceCase(GAP, 'gap', mode === 'code-only' ? 'ready' : 'wrong oracle'),
  ].join('\n');
}

function quote(source, file, line) {
  return { path: file, startLine: line, endLine: line, quote: source.split('\n')[line - 1] };
}

function reportedIssues(source, tests) {
  const issue = (key, category, target, evidence, name) => ({
    key, category, target, evidence, title: name, severity: 'blocking',
    regressionTests: [{ suite: 'http', name }],
  });
  return [
    issue('gap', 'verification_gap', 'http.test.mjs', quote(tests, 'http.test.mjs', tests.split('\n').findIndex(line => line.includes('wrong oracle')) + 1), GAP),
    issue('alpha', 'code_defect', SOURCE, quote(source, SOURCE, 3), A),
    issue('beta', 'code_defect', SOURCE, quote(source, SOURCE, 4), B),
  ];
}

async function localRuntime({ workspace }) {
  const url = pathToFileURL(path.join(workspace, SOURCE));
  const { createApp } = await import(url.href);
  const candidate = createApp();
  const html = await readFile(path.join(workspace, PAGE), 'utf8');
  const server = createServer((request, response) => {
    const json = request.url.startsWith('/api/');
    response.setHeader('content-type', json ? 'application/json' : 'text/html');
    response.end(json ? JSON.stringify(candidate.handle(request.url)) : html);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async stop() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      return { status: 'stopped', exitCode: 0, terminationConfirmed: true, sourceUnchanged: true };
    },
  };
}

function writes(source, otherFiles, receipt) {
  return {
    content: '', receipt, finishReason: 'tool_calls', toolCalls: [
      { name: 'write_file', arguments: { path: SOURCE, content: source } },
      ...otherFiles.map(file => ({ name: 'write_file', arguments: file })),
      { name: 'finish', arguments: { summary: 'Ready', checklistSelfCheck: buildValidCodingChecklist(SOURCE, source) } },
    ].map((call, index) => ({ id: `call-${index}`, ...call })),
  };
}

async function fixture(t, { mode = 'normal' } = {}) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-item-closure-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10 }));
  const tests = script(mode);
  const initial = app('bad-a', mode === 'green' ? 'beta' : 'bad-b');
  const initialSnapshot = {
    specResult: normalizeSpec({
      title: 'Review closure',
      requirements: cases.map(item => ({ id: item.reqIds[0], title: item.name, description: item.expectedResult })),
    }, REQUIREMENTS),
    taskPlan: {
      planningPolicy: 'legacy_layers', planRevision: 'item-fixture-r1',
      tasks: [{ id: 'TASK-001', title: 'Implement contracts', writePaths: [SOURCE, PAGE], dependsOn: [],
        requirementIds: cases.flatMap(item => item.reqIds), acceptance: ['Three endpoint behaviors'], estimateHours: 1 }],
    },
    designReview: { verdict: 'pass', testPlan: { testCases: cases, testMatrix: [], exitCriteria: [] } },
  };
  const graph = createDefaultWorkflowGraphDraft({ projectId: 'closure-project', executionMode: 'greenfield' });
  for (const node of graph.nodes) node.enabled = !['meeting', 'design_review', 'e2e_test'].includes(node.id);
  let latest = null, codingCalls = 0, resumed = false;
  const snapshots = [];
  const calls = [];
  const executions = [];
  const checkpointFile = path.join(rootDir, 'review-checkpoint.json');
  const run = (resume = null) => {
    resumed = Boolean(resume);
    return runAgenticDelivery({
      rootDir, acceptancePersistenceDir: rootDir, projectId: 'closure-project', runId: 'closure-run',
      requirements: REQUIREMENTS, workflowTemplate: 'fast', workflowGraph: graph,
      executable: null, useSandbox: false, runBrowser: false, verifyArchive: false, coldStartCheck: false,
      targetedReviewClosure: true, parallelReviewSeats: false, startRuntime: localRuntime,
      resumeFrom: {
        mode: 'resume_greenfield_gate', greenfieldSnapshot: resume?.greenfieldSnapshot ?? initialSnapshot,
        priorReceipts: resume?.priorReceipts, priorNodeTraces: resume?.priorNodeTraces, priorArtifacts: resume?.priorArtifacts,
      },
      onProgress(progress) {
        if (progress.scriptHashes && progress.suites) executions.push(progress);
      },
      async onStageSnapshot(stage, snapshot) {
        latest = structuredClone(snapshot);
        snapshots.push({ stage, plan: structuredClone(snapshot.greenfieldSnapshot.reworkPlan), tracker: structuredClone(snapshot.greenfieldSnapshot.bugTracker) });
        await writeFile(checkpointFile, JSON.stringify(latest), 'utf8');
      },
      llmForRole: role => ({
        planningPolicy: 'legacy_layers',
        async chat({ purpose, messages }) {
          const prompt = messages.map(item => item.content).join('\n');
          const receipt = { role, purpose, usageKnown: true, inputTokens: 1, outputTokens: 1, durationMs: 1 };
          calls.push({ role, purpose, prompt });
          const json = payload => ({ content: JSON.stringify(payload), finishReason: 'stop', receipt });
          if (role === 'coding') {
            codingCalls += 1;
            if (codingCalls === 1) return writes(initial, [{ path: PAGE, content: HTML }], receipt);
            if (codingCalls === 2) return writes(app('alpha', mode === 'green' ? 'beta' : 'bad-b'), [], receipt);
            assert.match(prompt, /beta contract/u);
            if (mode === 'repair-on-resume' && !resumed) return writes(app('alpha', 'still bad'), [], receipt);
            if (mode === 'scope') return writes(app('alpha', 'beta'), [{ path: PAGE, content: HTML + '\n<!-- outside item -->' }], receipt);
            if (mode === 'break-alpha') return writes(app('broken-again', 'beta'), [], receipt);
            return writes(app('alpha', 'beta'), [], receipt);
          }
          if (purpose === 'triage_suite_failure') return json({
            classification: 'code_defect', summary: 'Frozen alpha response violates the requirement',
            rationale: 'The alpha implementation returns bad-a', faultTarget: SOURCE,
            repairGuidance: 'Inspect the candidate and all failing tests independently.', evidence: quote(initial, SOURCE, 3),
          });
          if (purpose === 'generate_tests_1') return json({ httpTestCode: tests });
          if (purpose === 'generate_http_fragment_repair') {
            assert.match(prompt, /wrong oracle/u);
            assert.ok(!prompt.includes('assert.strictEqual(result.json.value, "alpha")'));
            return json({ fragmentCode: [acceptanceCase(GAP, 'gap', 'ready')] });
          }
          if (purpose === 'failure_triage_review') return json({
            verdict: 'fail', checklist: buildValidReviewChecklist('Verified frozen quotes and failed cases.'),
            issues: reportedIssues(initial, tests).filter(issue => !(issue.key === 'gap' && ['code-only', 'unexplained'].includes(mode))),
            summary: 'Independent findings for this candidate.',
          });
          assert.equal(purpose, 'independent_review');
          return json({ verdict: 'pass', checklist: buildValidReviewChecklist('Verified all final candidate evidence.'), issues: [], summary: 'Closed.' });
        },
      }),
    });
  };
  return { run, snapshots, calls, executions, checkpointFile, latest: () => latest, codingCalls: () => codingCalls };
}

test('mixed review repairs the gap on the original commit, promotes each defect, then performs one final regression and closure review', async t => {
  const flow = await fixture(t);
  const result = await flow.run();
  assert.equal(result.status, 'completed', JSON.stringify(result.blockedState ?? result.error));
  const plan = result.reworkPlan;
  assert.equal(plan.phase, 'release');
  assert.equal(plan.cursor, 2);
  assert.equal(plan.originReviewReceipt.candidateCommit, plan.originCommit);
  const [gap] = plan.verificationGaps;
  assert.notEqual(gap.proof.oldHash, gap.proof.newHash);
  assert.equal(gap.proof.before.candidateCommit, plan.originCommit);
  assert.equal(gap.proof.after.candidateCommit, plan.originCommit);
  const [one, two] = plan.codeItems;
  assert.equal(one.reproduction.candidateCommit, plan.originCommit);
  assert.equal(two.reproduction.candidateCommit, one.verification.candidateCommit);
  assert.equal(two.verification.candidateCommit, plan.activeCommit);
  assert.equal(plan.finalRegressionRef.candidateCommit, plan.activeCommit);
  assert.equal(plan.finalRegressionRef.execution.http.candidateCommit, plan.activeCommit);
  assert.equal(plan.closureReceipt.candidateCommit, plan.activeCommit);
  assert.equal(plan.closureReceipt.reviewScope.baseCommit, plan.originCommit);
  assert.equal(plan.closureReceipt.reviewScope.mode, 'incremental');
  assert.deepEqual(plan.closureReceipt.seats.map(seat => seat.seatId), ['panel']);
  assert.equal(plan.closureReceipt.receipts[0].candidateCommit, plan.activeCommit);
  assert.equal(gap.proof.receipts[0].candidateCommit, plan.originCommit);
  assert.equal(flow.calls.filter(call => call.purpose === 'independent_review').length, 1);
  assert.equal(flow.executions.filter(receipt => receipt.phase === 'final_regression').length, 1);
  assert.equal(result.delivery.candidateCommit, plan.activeCommit);
  for (const bug of result.bugTracker) {
    assert.deepEqual(bug.history.map(entry => entry.status), ['open', 'resolved_unverified', 'closed']);
    assert.equal(bug.closureEvidence.candidateCommit, plan.activeCommit);
  }
  const firstPromotion = flow.snapshots.find(snapshot => snapshot.plan?.cursor === 1);
  assert.equal(firstPromotion.tracker.find(bug => bug.key === 'alpha').status, 'resolved_unverified');
  assert.equal(firstPromotion.tracker.find(bug => bug.key === 'beta').status, 'open');
});

test('second item failure persists the first commit and resumes from the second item', async t => {
  const flow = await fixture(t, { mode: 'repair-on-resume' });
  const failed = await flow.run();
  assert.equal(failed.status, 'blocked', failed.error);
  assert.equal(failed.blockedState.reason, 'regression_failed');
  const saved = JSON.parse(await readFile(flow.checkpointFile, 'utf8'));
  assert.equal(saved.greenfieldSnapshot.reworkPlan.cursor, failed.blockedState.cursor);
  const active = saved.greenfieldSnapshot.reworkPlan.activeCommit;
  assert.equal(saved.greenfieldSnapshot.reworkPlan.cursor, 1);
  assert.equal(saved.greenfieldSnapshot.codingSnapshot.candidateCommit, active);
  const result = await flow.run(saved);
  assert.equal(result.status, 'completed', JSON.stringify(result.blockedState ?? result.error));
  assert.equal(result.reworkPlan.codeItems[0].verification.candidateCommit, active);
  assert.equal(result.reworkPlan.codeItems[1].reproduction.candidateCommit, active);
  assert.equal(flow.codingCalls(), 4);
  assert.equal(flow.calls.filter(call => call.purpose === 'failure_triage_review').length, 1);
  assert.equal(flow.calls.filter(call => call.purpose === 'generate_http_fragment_repair').length, 1);
});

test('multiple verified code defects can close without a gap or script revision', async t => {
  const flow = await fixture(t, { mode: 'code-only' });
  const result = await flow.run();
  assert.equal(result.status, 'completed', JSON.stringify(result.blockedState ?? result.error));
  assert.deepEqual(result.reworkPlan.verificationGaps, []);
  assert.equal(result.reworkPlan.scriptHashes.httpHash, result.reworkPlan.originScripts.httpHash);
  assert.equal(flow.executions.filter(receipt => receipt.phase === 'final_regression').length, 1);
  assert.equal(flow.calls.filter(call => call.purpose === 'generate_http_fragment_repair').length, 0);
});

test('a suite failure unexplained by the review blocks before any code micro-fix', async t => {
  const flow = await fixture(t, { mode: 'unexplained' });
  const result = await flow.run();
  assert.equal(result.status, 'blocked', result.error);
  assert.equal(result.blockedState.reason, 'unbound_regression');
  assert.equal(result.reworkPlan.verificationGaps[0].unexplained, true);
  assert.equal(flow.codingCalls(), 1);
});

for (const [mode, reason] of [
  ['scope', 'scope_conflict'], ['ambiguous', 'unbound_regression'], ['green', 'unbound_regression'], ['break-alpha', 'regression_failed'],
]) {
  test(`item 2 cannot promote when its proof is ${mode}`, async t => {
    const flow = await fixture(t, { mode });
    const result = await flow.run();
    assert.equal(result.status, 'blocked', result.error);
    assert.equal(result.blockedState.reason, reason, result.error);
    const plan = result.greenfieldSnapshot.reworkPlan;
    assert.equal(plan.cursor, 1);
    assert.equal(plan.activeCommit, plan.codeItems[0].verification.candidateCommit);
    assert.equal(result.greenfieldSnapshot.codingSnapshot.candidateCommit, plan.activeCommit);
    assert.equal(result.bugTracker.find(bug => bug.key === 'alpha').status, 'resolved_unverified');
    assert.equal(result.bugTracker.find(bug => bug.key === 'beta').status, 'open');
    assert.equal(flow.codingCalls(), ['ambiguous', 'green'].includes(mode) ? 2 : 3);
    assert.equal(flow.calls.filter(call => call.purpose === 'independent_review').length, 0);
  });
}

test('resume blocks stale script hashes and an upstream restart clears the worklist', async t => {
  const flow = await fixture(t, { mode: 'repair-on-resume' });
  const result = await flow.run();
  assert.equal(result.blockedState.reason, 'regression_failed', result.error);
  const snapshot = structuredClone(result.greenfieldSnapshot);
  snapshot.reworkPlan.scripts.httpTestCode += '\n// changed after checkpoint';
  const resumed = await flow.run({ ...flow.latest(), greenfieldSnapshot: snapshot });
  assert.equal(resumed.status, 'blocked');
  assert.equal(resumed.blockedState.reason, 'checkpoint_mismatch');
  assert.equal(flow.codingCalls(), 3);
  assert.equal(clearSnapshotFromNode(snapshot, 'planning').reworkPlan, null);
});

test('resolveReviewItemScope allows same-task multi-file target and evidence while rejecting cross-task target', () => {
  const html = '<div data-testid="user-name" hidden></div>\n';
  const js = 'document.querySelector("#profile").hidden = true;\n';
  const ctx = {
    lastCoding: { files: [
      { path: 'src/app.mjs', content: 'export const x = 1;\n' },
      { path: 'public/index.html', content: html },
      { path: 'public/app.js', content: js },
    ] },
    taskPlan: { tasks: [
      { id: 'TASK-001', writePaths: ['src/app.mjs'] },
      { id: 'TASK-004', writePaths: ['public/index.html', 'public/app.js', 'public/styles.css'] },
    ] },
  };
  const sameTask = resolveReviewItemScope(ctx, {
    target: 'public/index.html',
    evidence: { path: 'public/app.js', startLine: 1, endLine: 1, quote: js.trim() },
  });
  assert.equal(sameTask.taskId, 'TASK-004');
  assert.deepEqual(sameTask.allowedWritePaths, ['public/app.js', 'public/index.html']);

  const crossTask = resolveReviewItemScope(ctx, {
    target: 'src/app.mjs',
    evidence: { path: 'public/app.js', startLine: 1, endLine: 1, quote: js.trim() },
  });
  assert.equal(crossTask.reason, 'scope_conflict');
});
