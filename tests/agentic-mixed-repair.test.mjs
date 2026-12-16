import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAgenticAcceptance, ACCEPTANCE_POLICY_HASH } from '../lib/agentic/acceptance.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';
import { rewindCheckpoint } from '../lib/agentic/delivery/checkpoint.mjs';
import { createLocalSqliteRuntime } from './helpers/studio-fixture.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const commit = 'd'.repeat(40);
const files = [{ path: 'src/app.mjs', content: [
  'import {DatabaseSync} from "node:sqlite";',
  'export function createApp({databasePath}) {',
  ' const db = new DatabaseSync(databasePath);',
  ' db.exec("CREATE TABLE IF NOT EXISTS boots (value INTEGER); INSERT INTO boots VALUES (1)");',
  ' const count = db.prepare("SELECT count(*) AS n FROM boots").get().n;',
  ' return {handle(req) { return req.path === "/"',
  '  ? {status: 200, headers: {"content-type":"text/html"}, body: "<main>Boot " + count + "</main>"}',
  '  : {status: 200, headers: {"content-type":"application/json"}, body: JSON.stringify({items:[1,2]})};',
  ' }, close(){ db.close(); }};',
  '}',
].join('\n') }];
const sourceHash = computeSourceHash(files);
const name = '[TM-008] list returns an error';
const intro = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import {requestJson, resetApp} from "./harness.mjs";',
  'test("[TM-001] original",async()=>{await resetApp(); assert.equal((await requestJson("/")).status,200);});',
].join('\n');
const bad = 'test("' + name + '",async()=>{await resetApp(); assert.equal((await requestJson("/api")).status,500);});';
const fixed = 'test("[TM-008] list all items",async()=>{await resetApp(); const r=await requestJson("/api"); assert.equal(r.status,200); assert.deepEqual(r.json.items,[1,2]);});';
const httpTestCode = intro + '\n' + bad;
const scripts = { httpTestCode, httpHash: hash(httpTestCode), browserTestCode: '', browserHash: hash(''),
  parts: [{ batch: { kind: 'http', ids: [], rows: [{ id: 'TM-008', scenario: 'List all items' }] }, code: httpTestCode }] };
const defect = { key: 'unusable_item', category: 'code_defect', title: 'Cannot select item',
  target: 'src/app.mjs:6', symptom: 'Use persisted data', severity: 'blocking', evidenceStatus: 'reported' };
const gap = { key: 'unexpected_error', category: 'verification_gap', title: 'List must succeed',
  target: 'http.test.mjs:5', severity: 'blocking', detail: 'Assert all items' };

function attempt(letter) {
  const version = { candidateCommit: letter.repeat(40), sourceHash: letter === 'b' ? sourceHash : hash(letter) };
  return {
    ...version, routing: 'rework_code',
    http: { ...version, scriptHash: scripts.httpHash, cases: [{ name, passed: false, line: 5 }] },
    review: { ...version, complete: true, routing: 'rework_code', blockingCodeDefects: [defect], blockingVerificationGaps: [gap] },
  };
}

function retry(attempts) {
  const candidate = { status: 'completed', candidateCommit: 'b'.repeat(40), files, sourceHash };
  const execution = { sourceHash, sourceUnchanged: true, terminationConfirmed: true,
    http: { failures: [{ name }] }, browserSuite: { skipped: true } };
  const stage = { nodeId: 'e2e_test', candidateCommit: candidate.candidateCommit, execution, scripts };
  const data = { candidate, stage, policyHash: ACCEPTANCE_POLICY_HASH };
  const cp = { greenfieldSnapshot: { execution: { ...data, checksum: hash(JSON.stringify(data)) }, attempts } };
  return rewindCheckpoint(cp, 'coding').greenfieldSnapshot.codingDraft;
}

test('retry after a failed review recovers its code finding only for the matching frozen candidate and script', () => {
  const old = attempt('a'), last = attempt('b');
  const draft = retry([old, last]);
  assert.equal(draft.feedback.blockingIssues?.[0].key, defect.key);
  assert.ok(draft.feedback.reviewGaps.some(i => i.key === gap.key));
  assert.equal(draft.scripts.httpTestCode, httpTestCode);
  for (const wrong of [old, { ...last, review: { ...last.review, complete: false } },
    { ...last, review: { ...last.review, sourceHash: hash('other') } },
    { ...last, http: { ...last.http, scriptHash: hash('other') } }]) {
    assert.equal(retry([wrong]).feedback.blockingIssues?.length ?? 0, 0);
  }
});

async function verify(t, options) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-mixed-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  return runAgenticAcceptance({ requirements: 'List all items', candidateFiles: files, candidateCommit: commit,
    rootDir, runBrowser: false, startRuntime: createLocalSqliteRuntime(), ...options });
}
const review = issues => ({ content: JSON.stringify({ verdict: issues.length ? 'fail' : 'pass', summary: 'review', issues }) });

test('a repeated mixed finding is replayed first, then corrected by Verification before a fresh independent verdict', async t => {
  const calls = [], saved = [], tracer = createPipelineTracer();
  const previousScripts = retry([attempt('a'), attempt('b')]).scripts;
  const result = await verify(t, {
    previousScripts, tracer, onAcceptanceBoundary(stage) { if (stage.nodeId === 'api_test') saved.push(stage); },
    llm: { async chat({ role, messages }) {
      calls.push(role);
      if (role === 'verification') {
        assert.deepEqual(saved.map(s => s.execution.http.failed), [1]);
        assert.match(messages.at(-1).content, /unexpected_error/u);
        return { content: fixed };
      }
      const data = JSON.parse(messages.at(-1).content);
      assert.match(JSON.stringify(data.previousIssues), /unexpected_error/u);
      return review([defect]);
    } },
  });
  assert.deepEqual(calls, ['verification', 'review']);
  assert.deepEqual(saved.map(s => s.execution.http.failed), [1, 0]);
  assert.ok(saved.every(s => s.execution.sourceUnchanged && s.execution.terminationConfirmed && s.candidateCommit === commit));
  assert.equal(result.scripts.httpTestCode, intro + '\n' + fixed);
  assert.equal(previousScripts.httpTestCode, httpTestCode);
  assert.equal(result.execution.http.passed, 2);
  assert.equal(result.routing, 'rework_code');
  assert.equal(result.review.blockingCodeDefects[0].key, defect.key);
  assert.ok(tracer.listArtifacts().some(f => f.content === httpTestCode));
  assert.ok(tracer.listArtifacts().some(f => f.content === result.scripts.httpTestCode));
});

test('a new failure or a duplicate review of the same commit cannot authorize an assertion change', async t => {
  const a = attempt('a'), b = attempt('b');
  for (const prior of [[a], [b,b], [a,{ ...b, review: { ...b.review, complete: false } }],
    [a,{ ...b, http: { ...b.http, scriptHash: hash('other') } }], [a,b]]) {
    const config = prior[0] === a && prior[1] === b ? {
      candidateFiles: [{ ...files[0], content: files[0].content.replace('status: 200', 'status: 400') }],
    } : {};
    const result = await verify(t, { ...config, previousScripts: retry(prior).scripts,
      llm: { async chat({ role }) { assert.equal(role, 'review'); return review([defect]); } } });
    assert.equal(result.routing, 'rework_code');
    assert.equal(result.scripts.httpTestCode, httpTestCode);
    if (config.candidateFiles) assert.equal(result.execution.http.failed, 2);
  }
});

test('desktop verification can stop and restart the service with the same SQLite file inside a journey', async t => {
  const browserTestCode = [
    'import { test, expect } from "./fixtures.mjs";',
    'test("actual restart",async ({page,restartApp})=>{',
    ' await expect(page.locator("main")).toHaveText("Boot 1");',
    ' await page.reload(); await expect(page.locator("main")).toHaveText("Boot 1");',
    ' await restartApp(); await expect(page.locator("main")).toHaveText("Boot 2");',
    '});',
  ].join('\n');
  const result = await verify(t, { runBrowser: true, maxTestRounds: 1,
    previousScripts: { httpTestCode: intro, httpHash: hash(intro), browserTestCode, browserHash: hash(browserTestCode) },
    llm: { async chat({ role }) { assert.equal(role,'review'); return review([]); } } });
  assert.equal(result.execution.browserSuite.passed, 1, JSON.stringify(result.execution.browserSuite.failures));
  assert.equal(result.status, 'passed');
  assert.ok(result.execution.terminationConfirmed && result.execution.sourceUnchanged);
});

test('a mixed correction cannot delete tags, remove checks, or inject another statement', async () => {
  const { reviseDisputedCases } = await import('../lib/agentic/acceptance/review-repair.mjs');
  const feedback = { issues: [{ ...gap, caseName: name }] };
  for (const replacement of [bad, fixed.replace('[TM-008]', ''), fixed + '\n' + fixed,
    fixed.replace(/assert[.]equal.*;/u, 'await requestJson("/api");')]) {
    const chat = async () => ({ content: replacement });
    await assert.rejects(reviseDisputedCases(scripts.parts[0], { feedback }, chat, () => []));
    assert.equal(scripts.parts[0].code, httpTestCode);
  }
});

test('repeated browser gaps strengthen only the assigned passing case and rerun the entire desktop suite', async t => {
  const { retainReviewGaps } = await import('../lib/agentic/review/concerns.mjs');
  const header = 'import { test, expect } from "./fixtures.mjs";';
  const first = 'test("[TM-009] persist",async ({page})=>{await expect(page.locator("main")).toHaveText("Boot 1");});';
  const other = first.replace('[TM-009] persist', '[TM-007] first visit');
  const browserTestCode = [header, '{', first, '}', '{', other, '}'].join('\n');
  const browserHash = hash(browserTestCode);
  const browserTitles = ['[TM-009] persist', '[TM-007] first visit'];
  const previousScripts = retainReviewGaps({ httpTestCode: intro, httpHash: hash(intro), browserTestCode,
    browserHash, browserTitles }, ['a', 'b'].map(letter => {
    const prior = attempt(letter);
    prior.browser = { scriptHash: browserHash };
    prior.review.blockingVerificationGaps = [{ ...gap, key: 'verify_restart', target: 'browser.test.mjs:3',
      title: 'Verify persistence', detail: 'Require a real restart' }];
    return prior;
  }));
  const calls = [], boundaries = [];
  const result = await verify(t, { previousScripts, runBrowser: true, browserAuthoringMode: 'direct',
    onAcceptanceBoundary(s) { if (s.nodeId === 'e2e_test') boundaries.push(s); },
    llm: { async chat({ purpose, role, messages }) {
      calls.push(role);
      if (role === 'review') return review([]);
      assert.equal(purpose, 'playwright_generator');
      assert.match(messages[0].content, /restartApp/u);
      assert.match(messages[1].content, /verify_restart/u);
      return { content: [header, first.replace('{page}', '{page,restartApp}').replace('});',
        'await restartApp(); await expect(page.locator("main")).toHaveText("Boot 2");});')].join('\n') };
    } },
  });
  assert.equal(result.status, 'passed', result.error);
  assert.deepEqual(calls, ['verification', 'review']);
  assert.deepEqual(boundaries.map(b => b.execution.browserSuite.passed), [2, 2]);
  assert.ok(result.scripts.browserTestCode.includes(other));
  assert.ok(result.scripts.browserTestCode.includes('await restartApp()'));
  assert.equal(result.scripts.httpTestCode, intro);
  assert.notEqual(result.scripts.browserHash, browserHash);
});
