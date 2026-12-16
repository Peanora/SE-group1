import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { createHash } from 'node:crypto';
import { caseEvidence } from '../lib/agentic/acceptance/playwright-evidence.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';
import { rewindCheckpoint } from '../lib/agentic/delivery/checkpoint.mjs';
import { runStaticAudit } from '../lib/agentic/static-audit.mjs';
import { ACCEPTANCE_POLICY_HASH } from '../lib/agentic/acceptance/validation.mjs';

test('restarting a frozen candidate carries the static blockers into Dev without approving checks', () => {
  const files = [{ path: 'src/app.mjs', content: 'export const list = db => db.prepare(\x60SELECT \x24{1}\x60).all();' }];
  const candidate = { status: 'completed', files, candidateCommit: 'b'.repeat(40), sourceHash: computeSourceHash(files) };
  const data = { candidate, staticAudit: runStaticAudit(files), policyHash: ACCEPTANCE_POLICY_HASH };
  const checksum = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const cp = { priorNodeTraces: {}, greenfieldSnapshot: { execution: { ...data, checksum } } };
  const next = rewindCheckpoint(cp, 'coding').greenfieldSnapshot;
  assert.equal(next.execution, undefined);
  assert.equal(next.codingDraft.fromFrozenCandidate, true);
  assert.deepEqual(next.codingDraft.feedback.staticBlockers, data.staticAudit.findings);
  assert.equal(next.codingDraft.feedback.staticBlockers[0].ruleId, 'SQL_TEMPLATE_CONCAT');
  assert.equal(next.codingDraft.feedback.staticBlockers[0].line, 1);
  cp.greenfieldSnapshot.execution.staticAudit.findings.length = 0;
  assert.throws(() => rewindCheckpoint(cp, 'coding'), /变化/u);
});

test('healer sees dynamic button names and the furthest step reached before a regression', () => {
  const files = [
    { path: 'public/app.js', content: [
      'function buttons(row) { return \x60<button data-testid="approve-\x24{row.id}">审批通过</button><button>确认归还</button>\x60; }',
      'const note = "private-unrelated-value";',
    ].join('\n') },
    { path: 'src/app.mjs', content: 'const admin = "<button>hidden-server</button>";' },
  ];
  const msg = caseEvidence({ candidateFiles: files, requirements: '卡片操作' }, { name: '应用' },
    ['Error | > 145 | await next.click()', 'Error | > 103 | await old.click()']);
  assert.match(msg, /审批通过/u);
  assert.match(msg, /确认归还/u);
  assert.match(msg, /145.*103/u);
  assert.doesNotMatch(msg, /private-unrelated|hidden-server|row\.id/u);
});

test('cancelling a long MCP session only sends cancellation to the live request', async () => {
  const { withMcpSignal } = await import('../lib/agentic/acceptance/playwright-session.mjs');
  const controller = new AbortController();
  let cancellations = 0;
  for (let i = 0; i < 50; i++) {
    await withMcpSignal(controller.signal, async signal => {
      signal.addEventListener('abort', () => cancellations++);
    });
  }
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  const pending = withMcpSignal(controller.signal, signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { cancellations++; reject(signal.reason); });
  }));
  controller.abort(new Error('paused'));
  await assert.rejects(pending, /paused/u);
  assert.equal(cancellations, 1);
  await assert.rejects(withMcpSignal(controller.signal, () => assert.fail('already cancelled')), /paused/u);
});

test('a Dev correction during browser authoring reuses scripts and the partial plan, never prior results', () => {
  const hash = data => createHash('sha256').update(data).digest('hex');
  const files = [{ path: 'src/app.mjs', content: 'export const createApp = () => ({});' }];
  const sourceHash = computeSourceHash(files);
  const candidateCommit = 'a'.repeat(40);
  const httpTestCode = 'import test from "node:test";import assert from "node:assert";import { requestJson } from "./harness.mjs";test("first",async()=>{const r=await requestJson("/health");assert.equal(r.status,200);});';
  const draft = { scenarios: [{ name: 'one' }, { name: 'two' }], nextCase: 1,
    blocks: ['{first verified body}'], initial: 'second unfinished script', sourceHash: 'prior' };
  const stage = { nodeId: 'api_test', candidateCommit, draft,
    scripts: { httpTestCode, httpHash: hash(httpTestCode), browserTestCode: '' },
    execution: { sourceHash, terminationConfirmed: true, sourceUnchanged: true, http: { passed: 2 } },
  };
  const data = { candidate: { status: 'completed', files, candidateCommit, sourceHash }, stage,
    policyHash: hash('agentic-acceptance-playwright-v6') };
  const cp = { priorNodeTraces: {}, priorArtifacts: [{ nodeId: 'e2e_test', name: 'playwright-plan-r1.md' }],
    greenfieldSnapshot: { execution: { ...data, checksum: hash(JSON.stringify(data)) } } };
  const restart = rewindCheckpoint(cp, 'coding');
  const state = restart.greenfieldSnapshot;
  assert.equal(state.execution, undefined);
  assert.equal(state.codingDraft.scripts.httpTestCode, httpTestCode);
  assert.deepEqual(state.codingDraft.scripts.browserDraft, draft);
  assert.equal(restart.priorArtifacts[0].name, 'playwright-plan-r1.md');
  cp.greenfieldSnapshot.execution.stage.draft.nextCase = 99;
  assert.throws(() => rewindCheckpoint(cp, 'coding'), /校验|变化|版本/u);
});

test('finished browser retries keep runtime evidence and allow a disputed diagnosis to use the failed-case healer', async () => {
  const { ACCEPTANCE_POLICY_HASH } = await import('../lib/agentic/acceptance/validation.mjs');
  const hash = data => createHash('sha256').update(data).digest('hex');
  const files = [{ path: 'src/app.mjs', content: 'export const createApp = () => ({});' }];
  const sourceHash = computeSourceHash(files);
  const candidateCommit = 'a'.repeat(40);
  const httpTestCode = 'import test from "node:test";import assert from "node:assert";import { requestJson } from "./harness.mjs";test("first",async()=>{const r=await requestJson("/health");assert.equal(r.status,200);});';
  const browserTestCode = 'import {test,expect} from "./fixtures.mjs";test("counter",async({page})=>{await expect(page.locator("h1")).toHaveText("2");});';
  function restart(kind) {
    const failure = { stage: kind, name: 'counter (desktop)', message: 'failed' };
    const browserSuite = { failures: [failure], applicationFailures: [failure], cases: [{ title: 'counter', passed: false }] };
    const stage = { nodeId: 'e2e_test', candidateCommit,
      scripts: { httpTestCode, httpHash: hash(httpTestCode), browserTestCode, browserHash: hash(browserTestCode) },
      execution: { sourceHash, terminationConfirmed: true, sourceUnchanged: true, http: { passed: 2 }, browserSuite } };
    const data = { candidate: { status: 'completed', files, candidateCommit, sourceHash }, stage, policyHash: ACCEPTANCE_POLICY_HASH };
    const cp = { priorNodeTraces: {}, greenfieldSnapshot: { execution: { ...data, checksum: hash(JSON.stringify(data)) } } };
    return rewindCheckpoint(cp, 'e2e_test', 'Check the quantity').greenfieldSnapshot.execution.stage;
  }
  assert.equal(restart('debug').draft.resumeCode, browserTestCode);
  const actual = restart('authoring');
  assert.equal(actual.draft, undefined);
  assert.equal(actual.scripts.applicationFailures[0].stage, 'authoring');
});

test('strict locator evidence helps narrow duplicates without accepting a different element', () => {
  const input = { requirements: '登录', candidateFiles: [{ path: 'public/index.html',
    content: '<span data-testid="signed-user"></span><span data-testid="role-badge"></span>' }] };
  const msg = caseEvidence(input, { name: '登录' }, [], 'strict mode violation: locator("h2") resolved to 3 elements');
  assert.match(msg, /getByTestId/u);
  assert.match(msg, /role-badge/u);
  assert.match(msg, /exact: true/u);
  assert.match(msg, /never.*first/i);
});
