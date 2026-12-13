import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT_BUDGETS,
  estimateMessagesTokens,
} from '../lib/agentic/context-budget.mjs';
import {
  REVIEW_SEATS,
  buildReviewMessages,
  planReviewMessageShards,
  planReviewShards,
} from '../lib/agentic/prompts/review.mjs';
import { buildReviewScope } from '../lib/agentic/review/scope.mjs';
import { runReviewSeat } from '../lib/agentic/review/seats.mjs';
import { verifyShardCoverage } from '../lib/agentic/review/sharding.mjs';

function makePassingExecutionResult() {
  return {
    allPassed: true,
    sourceUnchanged: true,
    terminationConfirmed: true,
    http: { ok: true, skipped: false, passed: 2, failed: 0, cases: [{ name: 'api ok', passed: true }], failures: [] },
    browserSuite: { ok: true, skipped: false, passed: 1, failed: 0, cases: [{ name: 'ui ok', passed: true }], failures: [], repairNotes: [] },
  };
}

function makeLongLineWithMarker(prefix, marker, totalBytes) {
  const half = Math.ceil((totalBytes - prefix.length - marker.length - 2) / 2);
  return `${prefix}${'a'.repeat(half)}${marker}${'b'.repeat(half)}";\n`;
}

const RESOLVED_STATIC_AUDIT = {
  passed: true,
  metrics: { totalFiles: 1, totalLoc: 10, totalSloc: 10, kloc: 0.01 },
  errorCount: 0,
  warnCount: 0,
  findings: [],
  lint: { status: 'completed', findings: [] },
};

test('F2-1: unsharded small project (including 8 files + both scripts) preserves original fields, avoids duplicate scripts and keeps 1 call', () => {
  const files8 = Array.from({ length: 8 }, (_, i) => ({
    path: `src/mod${i}.mjs`,
    content: `export function fn${i}() { return ${i}; }\n`,
  }));
  const httpTestCode = 'import test from "node:test";\ntest("HTTP_UNIQUE_TOKEN_1", () => {});\n';
  const browserTestCode = 'import { test } from "./fixtures.mjs";\ntest("BROWSER_UNIQUE_TOKEN_1", async () => {});\n';
  const previousIssues = [{ key: 'old_bug', target: 'src/mod0.mjs', severity: 'blocking' }];
  const executionResult = makePassingExecutionResult();

  for (const seat of [null, REVIEW_SEATS[0]]) {
    const plan = planReviewMessageShards({
      seat,
      requirements: 'Small 8-file app',
      candidateFiles: files8,
      httpTestCode,
      browserTestCode,
      executionResult,
      staticAudit: RESOLVED_STATIC_AUDIT,
      previousIssues,
    });
    assert.equal(plan.totalShards, 1, '8 small files + both scripts within budget must stay 1 unsharded call');
    const shard = plan.shards[0];
    assert.equal(shard.overBudget, false);
    assert.deepEqual(shard.payload.candidateFiles, files8);
    assert.equal(shard.payload.httpTestCode, httpTestCode);
    assert.equal(shard.payload.browserTestCode, browserTestCode);
    assert.equal(shard.payload.testScripts, undefined, 'Unsharded payload must not duplicate scripts in testScripts');
    assert.equal(shard.payload.reviewSharding, undefined);
    assert.equal(shard.payload.executionSummary.allPassed, true);
    assert.deepEqual(shard.payload.previousIssues, previousIssues);

    // Ensure neither script content is sent twice in serialized user message.
    const rawUser = shard.messages[1].content;
    assert.equal(rawUser.split('HTTP_UNIQUE_TOKEN_1').length - 1, 1);
    assert.equal(rawUser.split('BROWSER_UNIQUE_TOKEN_1').length - 1, 1);
    if (!seat) {
      assert.doesNotMatch(shard.messages[0].content, /parallel|checklist|startLine/iu);
    }
  }

  // Legacy buildReviewMessages with shard from planReviewShards must not drop scripts.
  const legacySingle = planReviewShards(files8.slice(0, 2));
  assert.equal(legacySingle.length, 1);
  const legacyMsgs = buildReviewMessages({
    requirements: 'Legacy single shard',
    candidateFiles: files8.slice(0, 2),
    httpTestCode,
    browserTestCode: '',
    executionResult,
    shard: legacySingle[0],
  });
  const legacyPayload = JSON.parse(legacyMsgs[1].content);
  assert.equal(legacyPayload.httpTestCode, httpTestCode);
  assert.equal(legacyPayload.browserTestCode, '');
  assert.equal(legacyPayload.testScripts, undefined);
});

test('F2-2: incremental script-only change (small, huge single-line, and script deletion) stays bounded, lossless and never leaks unchanged files', async () => {
  const unchangedSrc = { path: 'src/app.mjs', content: 'export const UNCHANGED_SRC_MARKER = 1;\n' };
  const unchangedBrowser = { path: 'browser.test.mjs', content: '/* UNCHANGED_BROWSER_ONLY_MARKER */\n' };
  const oldHttp = 'import test from "node:test";\ntest("old", () => { /* OLD_HTTP */ });\n';
  const newHttpSmall = 'import test from "node:test";\ntest("new", () => { /* NEW_HTTP_SMALL */ });\n';

  // Positive A: small script-only edit.
  const scopeSmall = buildReviewScope({
    candidateFiles: [unchangedSrc, { path: 'http.test.mjs', content: newHttpSmall }, unchangedBrowser],
    previousFiles: [unchangedSrc, { path: 'http.test.mjs', content: oldHttp }, unchangedBrowser],
    baseCommit: '1'.repeat(40),
    candidateCommit: '1'.repeat(40),
  });
  assert.equal(scopeSmall.mode, 'incremental');

  const smallPlan = planReviewMessageShards({
    seat: REVIEW_SEATS[3],
    requirements: 'Verify script-only update',
    candidateFiles: [unchangedSrc],
    httpTestCode: newHttpSmall,
    browserTestCode: unchangedBrowser.content,
    executionResult: makePassingExecutionResult(),
    staticAudit: RESOLVED_STATIC_AUDIT,
    reviewScope: scopeSmall,
  });
  assert.equal(smallPlan.totalShards, 1);
  const sp = smallPlan.shards[0];
  assert.deepEqual(sp.payload.candidateFiles, []);
  assert.equal(sp.payload.httpTestCode, undefined);
  assert.equal(sp.payload.browserTestCode, undefined);
  assert.equal(sp.payload.testScripts.length, 1);
  assert.equal(sp.payload.testScripts[0].path, 'http.test.mjs');
  assert.match(sp.payload.testScripts[0].content, /NEW_HTTP_SMALL/u);
  assert.doesNotMatch(sp.messages[1].content, /UNCHANGED_SRC_MARKER|UNCHANGED_BROWSER_ONLY_MARKER/u);
  assert.match(sp.messages[0].content, /testScripts/u, 'System prompt must describe testScripts when payload uses testScripts');

  // Positive B: huge single-line browser script-only edit stays within review_shard and keeps middle marker in both content and diff.
  const newBrowserHuge = makeLongLineWithMarker('export const hugeBrowser = "', 'BROWSER_ONLY_HUGE_MID', 96 * 1024);
  const scopeHuge = buildReviewScope({
    candidateFiles: [unchangedSrc, { path: 'http.test.mjs', content: oldHttp }, { path: 'browser.test.mjs', content: newBrowserHuge }],
    previousFiles: [unchangedSrc, { path: 'http.test.mjs', content: oldHttp }, unchangedBrowser],
    baseCommit: '1'.repeat(40),
    candidateCommit: '1'.repeat(40),
  });
  const hugePlan = planReviewMessageShards({
    seat: null,
    requirements: 'Verify huge script-only update',
    candidateFiles: [unchangedSrc],
    httpTestCode: oldHttp,
    browserTestCode: newBrowserHuge,
    executionResult: makePassingExecutionResult(),
    reviewScope: scopeHuge,
  });
  assert.ok(hugePlan.totalShards >= 2);
  let scriptMidHits = 0;
  let diffMidHits = 0;
  for (const shard of hugePlan.shards) {
    assert.ok(shard.messageTokens <= CONTEXT_BUDGETS.review_shard);
    assert.doesNotMatch(shard.messages[1].content, /UNCHANGED_SRC_MARKER|OLD_HTTP/u);
    assert.doesNotMatch(shard.messages[0].content, /parallel|checklist|startLine/iu);
    assert.match(shard.messages[0].content, /reviewSharding/u);
    for (const s of shard.payload.testScripts || []) {
      assert.doesNotMatch(s.content, /^\d+\[\d+\.\.\d+\]: \d+\[/u, 'Must never double-prefix offset chunks');
      if (s.content.includes('BROWSER_ONLY_HUGE_MID')) scriptMidHits += 1;
    }
    for (const ch of shard.payload.reviewScope?.changes || []) {
      if (ch.patch?.includes('BROWSER_ONLY_HUGE_MID')) diffMidHits += 1;
    }
  }
  assert.ok(scriptMidHits >= 1, 'Middle marker in changed script content must not be lost');
  assert.ok(diffMidHits >= 1, 'Middle marker in changed script diff must not be lost');

  // Negative: incremental deletion of many files (orphan diffs) must be sharded within budget and tracked in unreviewedScope on failure.
  const deletedFiles = Array.from({ length: 16 }, (_, i) => ({
    path: `src/removed${i}.mjs`,
    content: Array.from({ length: 80 }, (_, line) => `export const del_${i}_${line} = "DELETED_CONTENT_${i}_${line}";`).join('\n'),
  }));
  const scopeDeleted = buildReviewScope({
    candidateFiles: [],
    previousFiles: deletedFiles,
    baseCommit: '1'.repeat(40),
    candidateCommit: '2'.repeat(40),
  });
  assert.equal(scopeDeleted.files.length, 0);
  assert.equal(scopeDeleted.changes.length, 16);

  const deletedPlan = planReviewMessageShards({
    seat: null,
    requirements: 'Verify deleted files',
    candidateFiles: [],
    executionResult: makePassingExecutionResult(),
    reviewScope: scopeDeleted,
  });
  assert.ok(deletedPlan.totalShards >= 2, 'Large set of deleted file diffs must shard instead of overflowing shard 1');
  for (const shard of deletedPlan.shards) {
    assert.ok(shard.messageTokens <= CONTEXT_BUDGETS.review_shard);
    assert.ok(shard.coveredRanges.length > 0, 'Deleted diffs must be tracked in coveredRanges');
  }
  const failedDeletedSeat = await runReviewSeat({
    seat: null,
    llm: {
      async chat({ purpose }) {
        if (purpose.endsWith('_shard_2')) return { content: 'bad json', receipt: { role: 'review', purpose } };
        return { content: JSON.stringify({ verdict: 'pass', summary: 'ok', issues: [] }), receipt: { role: 'review', purpose } };
      },
    },
    requirements: 'Verify deleted files',
    candidateFiles: [],
    httpTestCode: '',
    browserTestCode: '',
    executionResult: makePassingExecutionResult(),
    resolvedStaticAudit: RESOLVED_STATIC_AUDIT,
    previousIssues: [],
    bugTracker: [],
    reviewScope: scopeDeleted,
    knowledge: null,
    knowledgeError: null,
    attempt: 1,
    candidateCommit: '2'.repeat(40),
    sourceHash: 'c'.repeat(64),
    tracer: null,
    signal: null,
    receipts: [],
  });
  assert.equal(failedDeletedSeat.complete, false);
  assert.equal(failedDeletedSeat.verdict, 'incomplete');
  assert.ok(failedDeletedSeat.unreviewedScope.unreviewedPaths.length > 0, 'Unreviewed scope must list deleted file paths');
});

test('F2-3: empty repository handles clean pass, malformed fail-closed, and huge test-script-only sharding', async () => {
  // Positive A: completely empty repo passes cleanly in 1 unsharded call.
  let seenPayload = null;
  const emptyPass = await runReviewSeat({
    seat: null,
    llm: {
      async chat({ purpose, messages }) {
        seenPayload = JSON.parse(messages[1].content);
        return { content: JSON.stringify({ verdict: 'pass', summary: 'Empty repo reviewed', issues: [] }), receipt: { role: 'review', purpose } };
      },
    },
    requirements: 'Empty repo',
    candidateFiles: [],
    httpTestCode: '',
    browserTestCode: '',
    executionResult: makePassingExecutionResult(),
    resolvedStaticAudit: RESOLVED_STATIC_AUDIT,
    previousIssues: [],
    bugTracker: [],
    reviewScope: { mode: 'full', changes: [] },
    knowledge: null,
    knowledgeError: null,
    attempt: 1,
    candidateCommit: 'a'.repeat(40),
    sourceHash: 'b'.repeat(64),
    tracer: null,
    signal: null,
    receipts: [],
  });
  assert.equal(emptyPass.complete, true);
  assert.equal(emptyPass.verdict, 'pass');
  assert.deepEqual(seenPayload.candidateFiles, []);
  assert.equal(seenPayload.httpTestCode, '');
  assert.equal(seenPayload.browserTestCode, '');
  assert.equal(seenPayload.testScripts, undefined);

  // Negative: empty repo malformed reply fails closed with accurate empty-scope notice.
  const emptyMalformed = await runReviewSeat({
    seat: null,
    llm: { async chat({ purpose }) { return { content: 'not-json', receipt: { role: 'review', purpose } }; } },
    requirements: 'Empty repo malformed',
    candidateFiles: [],
    httpTestCode: '',
    browserTestCode: '',
    executionResult: makePassingExecutionResult(),
    resolvedStaticAudit: RESOLVED_STATIC_AUDIT,
    previousIssues: [],
    bugTracker: [],
    reviewScope: { mode: 'full', changes: [] },
    knowledge: null,
    knowledgeError: null,
    attempt: 1,
    candidateCommit: 'a'.repeat(40),
    sourceHash: 'b'.repeat(64),
    tracer: null,
    signal: null,
    receipts: [],
  });
  assert.equal(emptyMalformed.complete, false);
  assert.equal(emptyMalformed.verdict, 'incomplete');
  assert.deepEqual(emptyMalformed.unreviewedScope.incompleteShards, [1]);
  assert.match(emptyMalformed.unreviewedScope.notice, /空审查范围/u);

  // Positive B: empty candidateFiles + huge single-line httpTestCode shards cleanly without losing middle.
  const hugeHttp = makeLongLineWithMarker('const payload = "', 'EMPTY_REPO_HTTP_MID', 96 * 1024);
  const plan = planReviewMessageShards({
    seat: null,
    requirements: 'Empty repo with huge script',
    candidateFiles: [],
    httpTestCode: hugeHttp,
    browserTestCode: '',
    executionResult: makePassingExecutionResult(),
  });
  assert.ok(plan.totalShards >= 2);
  assert.ok(plan.shards.every(s => s.messageTokens <= CONTEXT_BUDGETS.review_shard));
  assert.ok(plan.shards.some(s => s.messages[1].content.includes('EMPTY_REPO_HTTP_MID')));
});

test('F2-4: offset re-split preserves exact global offsets and middle markers, system prompt stays prefix-consistent across shards, and verifyShardCoverage rejects missing shards', () => {
  // Trigger re-split of an already offset-sliced single line by giving shard 1 a large requirementsBaseline under tight maxMessageTokens.
  const hugeSingleLine = {
    path: 'src/minified.mjs',
    content: makeLongLineWithMarker('export const bundle = "', 'RESPLIT_OFFSET_MID_MARKER', 40 * 1024),
  };
  const httpTestCode = 'import test from "node:test";\ntest("x", () => {});\n';
  const previousIssues = [
    { key: 'http_route', target: 'httpTestCode', severity: 'blocking' },
    { key: 'line_ref', target: 'src/minified.mjs:1', severity: 'blocking' },
  ];

  const plan = planReviewMessageShards({
    seat: REVIEW_SEATS[1],
    requirements: 'Check minified single line re-split',
    requirementsBaseline: { items: Array.from({ length: 120 }, (_, i) => `Requirement baseline item ${i} with extra details`) },
    candidateFiles: [hugeSingleLine],
    httpTestCode,
    browserTestCode: '',
    executionResult: makePassingExecutionResult(),
    staticAudit: RESOLVED_STATIC_AUDIT,
    previousIssues,
    maxMessageTokens: 5000,
    maxShardTokens: 4500,
  });

  assert.ok(plan.totalShards >= 3, `Expected >=3 shards under tight budget, got ${plan.totalShards}`);
  const firstSys = plan.shards[0].messages[0].content;
  assert.match(firstSys, /reviewSharding/u);
  assert.match(firstSys, /evidence\.quote/u);

  const offsetEntries = [];
  let httpIssueSeenOnHttpShard = false;
  for (const shard of plan.shards) {
    assert.equal(shard.messages[0].content, firstSys, 'All shards of a seat must share identical system prompt for prefix reuse');
    assert.ok(
      estimateMessagesTokens(shard.messages) <= 5000,
      `Shard ${shard.shardIndex} exceeded tight 5000 token budget: ${shard.messageTokens}`,
    );
    for (const file of shard.payload.candidateFiles) {
      if (Number.isInteger(file.startOffset)) {
        offsetEntries.push(file);
        assert.ok(file.content.startsWith(`${file.startLine}[${file.startOffset}..${file.endOffset}]: `));
        assert.doesNotMatch(file.content, /^\d+\[\d+\.\.\d+\]: \d+\[/u, 'Re-split offset chunk must not double-prefix');
        assert.equal(file.lineLength, hugeSingleLine.content.trimEnd().length);
      }
    }
    if (shard.coveredPaths.includes('http.test.mjs')) {
      httpIssueSeenOnHttpShard = shard.payload.previousIssues.some(i => i.key === 'http_route');
    }
  }
  assert.ok(offsetEntries.length >= 3);
  assert.ok(
    offsetEntries.some(e => e.content.includes('RESPLIT_OFFSET_MID_MARKER')),
    'Middle marker must survive tight re-splitting intact',
  );
  assert.equal(offsetEntries[0].startOffset, 0);
  assert.equal(offsetEntries.at(-1).endOffset, hugeSingleLine.content.trimEnd().length);
  assert.equal(httpIssueSeenOnHttpShard, true, 'Follow-up shard owning http.test.mjs must retain previous issue targeting httpTestCode');

  // Negative coverage check: silently dropping a shard record or executedShard must fail closed.
  const allCompleteRecords = plan.shards.map(() => ({ complete: true }));
  const dropped = verifyShardCoverage({
    plan,
    executedShards: plan.shards.slice(0, plan.shards.length - 1),
    shardRecords: allCompleteRecords.slice(0, plan.shards.length - 1),
  });
  assert.equal(dropped.complete, false);
  assert.ok(dropped.unreviewedScope.incompleteShards.includes(plan.totalShards));
  assert.match(dropped.unreviewedScope.notice, /未审范围/u);

  const mismatchedExec = verifyShardCoverage({
    plan,
    executedShards: plan.shards.slice(0, plan.shards.length - 1),
    shardRecords: allCompleteRecords,
  });
  assert.equal(mismatchedExec.complete, false);
  assert.equal(mismatchedExec.unreviewedScope.reason, 'shard_count_mismatch');
});
