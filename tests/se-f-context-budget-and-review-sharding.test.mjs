import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CONTEXT_BUDGETS,
  estimateMessagesTokens,
  planFileShards,
} from '../lib/agentic/context-budget.mjs';
import {
  AGENTIC_BUDGET,
  allocateCodingBudget,
  allocateVerificationBudget,
  captureStageSnapshot,
  cleanupDeliveryContext,
  createDeliveryContext,
} from '../lib/agentic/nodes/context.mjs';
import {
  REVIEW_SEATS,
  buildReviewMessages,
  planReviewMessageShards,
} from '../lib/agentic/prompts/review.mjs';
import { buildReviewScope } from '../lib/agentic/review/scope.mjs';
import { runReviewSeat } from '../lib/agentic/review/seats.mjs';
import { reviewCandidateAndTests } from '../lib/agentic/acceptance/review.mjs';

function makeExactTokenAscii(targetBodyTokens) {
  // estimateMessagesTokens([{ role: 'user', content }]) = 6 + ceil(len * 0.28)
  const chars = Math.max(1, Math.floor((targetBodyTokens - 6) / 0.28));
  let text = 'x'.repeat(chars);
  while (estimateMessagesTokens([{ role: 'user', content: text }]) < targetBodyTokens) {
    text += 'x';
  }
  return text;
}

function makePassingExecutionResult() {
  return {
    allPassed: true,
    sourceUnchanged: true,
    terminationConfirmed: true,
    http: { ok: true, skipped: false, passed: 2, failed: 0, cases: [{ name: 'api ok', passed: true }], failures: [] },
    browserSuite: { ok: true, skipped: false, passed: 2, failed: 0, cases: [{ name: 'ui ok', passed: true }], failures: [], repairNotes: [] },
  };
}

function makeLongLineWithMarker(prefix, marker, totalBytes) {
  const half = Math.ceil((totalBytes - prefix.length - marker.length - 2) / 2);
  return `${prefix}${'a'.repeat(half)}${marker}${'b'.repeat(half)}";\n`;
}

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-se-f-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('F-1: 16x128KiB super-long single-line sources + long HTTP/browser scripts preserve all middle markers with line/offset traceability within review_shard message budget', async () => {
  const candidateFiles = Array.from({ length: 16 }, (_, i) => ({
    path: `src/mod${i}.mjs`,
    content: makeLongLineWithMarker(`export const mod${i} = "`, `SRC_MID_MARKER_${i}`, 128 * 1024),
  }));
  const httpTestCode = [
    'import test from "node:test";',
    makeLongLineWithMarker('const httpFixture = "', 'HTTP_SINGLELINE_MID_MARKER', 48 * 1024).trimEnd(),
    ...Array.from({ length: 420 }, (_, i) => (
      i === 210
        ? 'test("HTTP_MULTILINE_MID_MARKER", async () => { /* middle assertion */ });'
        : `test("http case ${i}", async () => { /* padding line ${i} */ });`
    )),
  ].join('\n');
  const browserTestCode = [
    'import { test, expect } from "@playwright/test";',
    makeLongLineWithMarker('const uiFixture = "', 'BROWSER_SINGLELINE_MID_MARKER', 48 * 1024).trimEnd(),
    ...Array.from({ length: 420 }, (_, i) => (
      i === 210
        ? 'test("BROWSER_MULTILINE_MID_MARKER", async ({ page }) => { await expect(page).toHaveTitle(/app/); });'
        : `test("desktop journey ${i}", async ({ page }) => { /* desktop padding ${i} */ });`
    )),
  ].join('\n');

  // Direct planFileShards must not clip single lines and must preserve line/offset metadata.
  const fileShards = planFileShards(candidateFiles, { maxShardTokens: 14_000 });
  assert.ok(fileShards.length >= 16);
  const allFileShardText = fileShards.flatMap(s => s.files.map(f => f.content)).join('\n');
  assert.doesNotMatch(allFileShardText, /compacted from/u);
  for (let i = 0; i < 16; i += 1) {
    assert.ok(allFileShardText.includes(`SRC_MID_MARKER_${i}`), `planFileShards missing SRC_MID_MARKER_${i}`);
  }
  const offsetChunks = fileShards.flatMap(s => s.files).filter(f => Number.isInteger(f.startOffset));
  assert.ok(offsetChunks.length >= 32, 'Expected character-offset traceable chunks for 128KiB single lines');
  assert.ok(offsetChunks.every(f => f.startLine === 1 && f.endLine === 1 && f.endOffset > f.startOffset && f.lineLength > 128 * 1024));

  // Full sharded seat execution via reviewCandidateAndTests.
  const sentRequests = [];
  const executionResult = makePassingExecutionResult();
  const reviewRes = await reviewCandidateAndTests({
    llm: {
      async chat({ purpose, messages }) {
        sentRequests.push({ purpose, messages, payload: JSON.parse(messages[1].content) });
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: `Reviewed ${purpose}`,
            checklist: [{ item: '源码与测试审查', status: 'pass', note: '已检查本分片内容' }],
            issues: [],
          }),
          receipt: { role: 'review', purpose, inputTokens: 1000, outputTokens: 80, usageKnown: true },
        };
      },
    },
    requirements: 'Build 16 modules with thorough HTTP and desktop browser tests.',
    requirementsBaseline: { prdId: 'PRD-F1', summary: 'Baseline requirements for shard 1 only', items: Array.from({ length: 20 }, (_, i) => `R-${i}`) },
    candidateFiles,
    httpTestCode,
    browserTestCode,
    executionResult,
    attempt: 1,
    round: 1,
    candidateCommit: 'a'.repeat(40),
    sourceHash: 'b'.repeat(64),
    parallelSeats: false,
  });

  assert.equal(reviewRes.complete, true, 'Normal large repo must complete without being falsely blocked');
  assert.equal(reviewRes.verdict, 'pass');
  assert.equal(reviewRes.seats[0].coverage.complete, true);
  assert.equal(reviewRes.seats[0].unreviewedScope, undefined);
  assert.ok(sentRequests.length > 16, `Expected >16 sharded requests, got ${sentRequests.length}`);

  // Every shard's FINAL assembled messages must stay within CONTEXT_BUDGETS.review_shard (20,000).
  for (const req of sentRequests) {
    const tokens = estimateMessagesTokens(req.messages);
    assert.ok(
      tokens <= CONTEXT_BUDGETS.review_shard,
      `Shard ${req.purpose} final messages exceeded review_shard budget: ${tokens} > ${CONTEXT_BUDGETS.review_shard}`,
    );
  }

  // Every middle marker across all 16 source files AND both test scripts must appear intact in actual LLM requests.
  const allRequestBodies = sentRequests.map(r => r.messages[1].content);
  for (let i = 0; i < 16; i += 1) {
    const marker = `SRC_MID_MARKER_${i}`;
    assert.ok(
      allRequestBodies.some(body => body.includes(marker)),
      `Complete shard request set missing ${marker}`,
    );
  }
  for (const marker of [
    'HTTP_SINGLELINE_MID_MARKER',
    'HTTP_MULTILINE_MID_MARKER',
    'BROWSER_SINGLELINE_MID_MARKER',
    'BROWSER_MULTILINE_MID_MARKER',
  ]) {
    assert.ok(
      allRequestBodies.some(body => body.includes(marker)),
      `Complete shard request set missing test script marker ${marker}`,
    );
  }

  // Test scripts must appear beyond shard 1 (not crammed/clipped only into shard 1).
  const scriptShardIndices = sentRequests
    .filter(r => Array.isArray(r.payload.testScripts) && r.payload.testScripts.length > 0)
    .map(r => r.payload.reviewSharding?.shardIndex);
  assert.ok(scriptShardIndices.some(idx => idx > 1), 'Long test scripts must span beyond shard 1');

  // Offset traceability must survive into the actual JSON payload sent to the model.
  const payloadOffsetChunks = sentRequests
    .flatMap(r => [...(r.payload.candidateFiles || []), ...(r.payload.testScripts || [])])
    .filter(entry => Number.isInteger(entry.startOffset));
  assert.ok(payloadOffsetChunks.length >= 32);
  assert.ok(payloadOffsetChunks.every(entry => entry.content.startsWith(`${entry.startLine}[${entry.startOffset}..${entry.endOffset}]: `)));

  // Different shards only carry necessary context: shard 1 has baseline & repoMap; shards > 1 omit duplicates.
  assert.ok(sentRequests[0].payload.requirementsBaseline);
  assert.ok(sentRequests[0].payload.repoMap);
  for (const req of sentRequests.slice(1)) {
    assert.equal(req.payload.requirementsBaseline, undefined, 'Follow-up shard should not duplicate requirementsBaseline');
    assert.equal(req.payload.repoMap, undefined, 'Follow-up shard should not duplicate repoMap');
  }

  // Negative check: single-shot buildReviewMessages without shard must stay bounded and declare unreviewedScope.
  const singleShot = buildReviewMessages({
    candidateFiles,
    requirements: 'Build 16 modules',
    httpTestCode,
    browserTestCode,
    executionResult,
  });
  assert.ok(estimateMessagesTokens(singleShot) <= CONTEXT_BUDGETS.review_shard);
  const singleShotPayload = JSON.parse(singleShot[1].content);
  assert.equal(singleShotPayload.reviewSharding.coverageComplete, false);
  assert.ok(singleShotPayload.reviewSharding.unreviewedScope.unreviewedPaths.includes('http.test.mjs'));
  assert.ok(singleShotPayload.reviewSharding.unreviewedScope.unreviewedPaths.includes('browser.test.mjs'));
  assert.match(singleShotPayload.reviewSharding.unreviewedScope.notice, /未审范围/u);
});

test('F-2: incomplete or truncated review shards fail closed with explicit unreviewedScope without blocking complete runs', async () => {
  const candidateFiles = Array.from({ length: 4 }, (_, i) => ({
    path: `src/huge${i}.mjs`,
    content: makeLongLineWithMarker(`export const h${i} = "`, `HUGE_MARK_${i}`, 80 * 1024),
  }));
  const executionResult = makePassingExecutionResult();

  // Negative 1: shard 2 returns malformed JSON -> seat is incomplete and names shard 2's unreviewed ranges.
  let callIdx = 0;
  const malformedRes = await runReviewSeat({
    seat: null,
    llm: {
      async chat({ purpose }) {
        callIdx += 1;
        if (callIdx === 2) return { content: 'not valid json', receipt: { role: 'review', purpose, inputTokens: 100, outputTokens: 10 } };
        return {
          content: JSON.stringify({ verdict: 'pass', summary: `ok ${callIdx}`, issues: [] }),
          receipt: { role: 'review', purpose, inputTokens: 100, outputTokens: 10 },
        };
      },
    },
    requirements: 'Check completeness',
    candidateFiles,
    httpTestCode: '',
    browserTestCode: '',
    executionResult,
    resolvedStaticAudit: { passed: true, metrics: { totalSloc: 4, kloc: 0.004 }, lint: { status: 'completed', findings: [] } },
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
  assert.equal(malformedRes.complete, false);
  assert.equal(malformedRes.verdict, 'incomplete');
  assert.equal(malformedRes.coverage.complete, false);
  assert.deepEqual(malformedRes.unreviewedScope.incompleteShards, [2]);
  assert.ok(malformedRes.unreviewedScope.unreviewedRanges.length > 0);
  assert.match(malformedRes.summary, /未审范围/u);

  // Negative 2: explicit maxShards cap truncates plan -> reports shard_limit_reached and unreviewed paths.
  const truncatedRes = await runReviewSeat({
    seat: null,
    llm: {
      async chat({ purpose }) {
        return {
          content: JSON.stringify({ verdict: 'pass', summary: 'partial ok', issues: [] }),
          receipt: { role: 'review', purpose, inputTokens: 100, outputTokens: 10 },
        };
      },
    },
    requirements: 'Check truncation notice',
    candidateFiles,
    httpTestCode: '',
    browserTestCode: '',
    executionResult,
    resolvedStaticAudit: { passed: true, metrics: { totalSloc: 4, kloc: 0.004 }, lint: { status: 'completed', findings: [] } },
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
    maxShards: 2,
  });
  assert.equal(truncatedRes.complete, false);
  assert.equal(truncatedRes.verdict, 'incomplete');
  assert.equal(truncatedRes.unreviewedScope.reason, 'shard_limit_reached');
  assert.ok(truncatedRes.unreviewedScope.unreviewedPaths.includes('src/huge3.mjs'));
  assert.match(truncatedRes.summary, /未审范围/u);
});

test('F-3: incremental 1050-line CSS diff avoids repeating large diff across shards and stays within message budget for both single and parallel seats', async () => {
  const oldCss = Array.from({ length: 1050 }, (_, i) => `.rule-${i + 1} { color: #111111; background: #fafafa; margin: ${i % 12}px; /* CSS_OLD_${i + 1} */ }`).join('\n');
  const newCss = Array.from({ length: 1050 }, (_, i) => `.rule-${i + 1} { color: #222222; background: #ffffff; padding: ${(i % 12) + 1}px; /* CSS_NEW_${i + 1} */ }`).join('\n');
  const unchangedJs = `export const stable = ${'1'.repeat(20_000)};\n`;

  const previousFiles = [
    { path: 'public/styles.css', content: oldCss },
    { path: 'public/unchanged.js', content: unchangedJs },
    { path: 'http.test.mjs', content: '/* UNCHANGED_HTTP_MARKER */' },
    { path: 'browser.test.mjs', content: '/* UNCHANGED_BROWSER_MARKER */' },
  ];
  const candidateFiles = [
    { path: 'public/styles.css', content: newCss },
    { path: 'public/unchanged.js', content: unchangedJs },
  ];

  const scope = buildReviewScope({
    candidateFiles: [
      ...candidateFiles,
      { path: 'http.test.mjs', content: '/* UNCHANGED_HTTP_MARKER */' },
      { path: 'browser.test.mjs', content: '/* UNCHANGED_BROWSER_MARKER */' },
    ],
    previousFiles,
    baseCommit: '1'.repeat(40),
    candidateCommit: '2'.repeat(40),
  });
  assert.equal(scope.mode, 'incremental');

  // Test with parallel seat payload (historically leaked entire reviewScope.files + reviewScope.changes on every shard).
  const seat = REVIEW_SEATS[1];
  const plan = planReviewMessageShards({
    seat,
    requirements: 'Update visual theme in public/styles.css',
    candidateFiles,
    httpTestCode: '/* UNCHANGED_HTTP_MARKER */',
    browserTestCode: '/* UNCHANGED_BROWSER_MARKER */',
    executionResult: makePassingExecutionResult(),
    staticAudit: { passed: true, metrics: { totalSloc: 1050, kloc: 1.05 }, findings: [], lint: { status: 'completed', findings: [] } },
    reviewScope: scope,
    codingChecklist: { version: 1, items: [{ id: 'REV-1', title: 'Check styles' }], closed: ['hash1', 'hash2'], reviews: [{ id: 'r1' }] },
  });

  assert.ok(plan.totalShards >= 2, `Expected multiple shards for 1050-line CSS diff, got ${plan.totalShards}`);
  let diffMarkerOldHits = 0;
  let diffMarkerNewHits = 0;
  let sourceMarkerMidHits = 0;

  for (const shard of plan.shards) {
    assert.ok(
      shard.messageTokens <= CONTEXT_BUDGETS.review_shard,
      `Incremental shard ${shard.shardIndex} exceeded review_shard budget: ${shard.messageTokens}`,
    );
    const payload = shard.payload;
    assert.equal(payload.reviewScope.files, undefined, 'reviewScope must never duplicate reviewScope.files in seat payloads');
    assert.doesNotMatch(shard.messages[1].content, /UNCHANGED_HTTP_MARKER|UNCHANGED_BROWSER_MARKER|public\/unchanged\.js/u);

    // Ensure no double line numbering (e.g. "1: 1: .rule-1")
    for (const file of payload.candidateFiles) {
      assert.doesNotMatch(file.content, /^\d+:\s+\d+:\s+/mu, 'Incremental lines must not be double-numbered');
      if (file.content.includes('CSS_NEW_525')) sourceMarkerMidHits += 1;
    }
    for (const ch of payload.reviewScope.changes || []) {
      if (ch.patch?.includes('CSS_OLD_525')) diffMarkerOldHits += 1;
      if (ch.patch?.includes('CSS_NEW_525')) diffMarkerNewHits += 1;
    }
  }

  assert.equal(sourceMarkerMidHits, 1, 'Middle CSS source line must appear exactly once across shards');
  assert.equal(diffMarkerOldHits, 1, 'Middle CSS diff removal must appear once, never repeated on every shard');
  assert.equal(diffMarkerNewHits, 1, 'Middle CSS diff addition must appear once, never repeated on every shard');

  // Verify end-to-end parallelSeats review completes cleanly with all 4 seats bounded.
  const allSent = [];
  const res = await reviewCandidateAndTests({
    llm: {
      async chat({ purpose, messages }) {
        allSent.push({ purpose, tokens: estimateMessagesTokens(messages), payload: JSON.parse(messages[1].content) });
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: 'CSS diff reviewed',
            checklist: [{ item: '样式一致性', status: 'pass', note: '已检查增量样式分片' }],
            issues: [],
          }),
          receipt: { role: 'review', purpose, inputTokens: 800, outputTokens: 60, usageKnown: true },
        };
      },
    },
    requirements: 'Update CSS theme',
    candidateFiles,
    previousCandidateFiles: previousFiles,
    httpTestCode: '/* UNCHANGED_HTTP_MARKER */',
    browserTestCode: '/* UNCHANGED_BROWSER_MARKER */',
    executionResult: makePassingExecutionResult(),
    parallelSeats: true,
    attempt: 2,
    round: 1,
    baseCommit: '1'.repeat(40),
    candidateCommit: '2'.repeat(40),
    sourceHash: '3'.repeat(64),
  });
  assert.equal(res.complete, true);
  assert.equal(res.verdict, 'pass');
  assert.ok(allSent.every(item => item.tokens <= CONTEXT_BUDGETS.review_shard));
  assert.ok(allSent.every(item => item.payload.reviewScope.files === undefined));
});

test('F-4: maxTotalInputTokens=1000 blocks first call 1126 (negative) and allows first call <=1000 with exact settlement (positive)', async t => {
  const rootDir = await makeTempDir(t);
  let providerCalls = 0;
  const ctx = await createDeliveryContext({
    rootDir,
    requirements: 'Token budget first call',
    budget: { maxTotalInputTokens: 1000 },
    llmForRole: () => ({
      async chat({ purpose }) {
        providerCalls += 1;
        return {
          content: 'ok',
          receipt: { role: 'spec', purpose, inputTokens: 420, outputTokens: 40, usageKnown: true },
        };
      },
    }),
  });
  t.after(() => cleanupDeliveryContext(ctx));

  const client = ctx.guardedLlm('spec');
  const msg1126 = [{ role: 'user', content: makeExactTokenAscii(1126) }];
  assert.equal(estimateMessagesTokens(msg1126), 1126);

  // Negative: first call exceeding 1000 must be blocked before provider invocation.
  await assert.rejects(
    client.chat({ purpose: 'too_large_first', messages: msg1126 }),
    err => err?.code === 'token_budget_exceeded' && err.usedTokens === 0 && err.nextCallTokens === 1126,
  );
  assert.equal(providerCalls, 0);
  assert.equal(ctx.totalCalls, 0);
  assert.equal(ctx.contextTelemetry.snapshot().reservedInputTokens, 0);

  // Positive: call within 1000 succeeds and settles exact actual (420), allowing another 566-token call (420 + 566 = 986 <= 1000).
  const msg566 = [{ role: 'user', content: makeExactTokenAscii(566) }];
  assert.equal(estimateMessagesTokens(msg566), 566);
  await client.chat({ purpose: 'first_ok', messages: msg566 });
  assert.equal(providerCalls, 1);
  assert.equal(ctx.contextTelemetry.snapshot().totalEffectiveInputTokens, 420);
  assert.equal(ctx.contextTelemetry.snapshot().reservedInputTokens, 0);

  await client.chat({ purpose: 'second_ok', messages: msg566 });
  assert.equal(providerCalls, 2);
  assert.equal(ctx.contextTelemetry.snapshot().totalEffectiveInputTokens, 840);

  // Next 286-token call exceeds 1000 (840 + 286 = 1126 > 1000).
  const msg286 = [{ role: 'user', content: makeExactTokenAscii(286) }];
  assert.equal(estimateMessagesTokens(msg286), 286);
  await assert.rejects(
    client.chat({ purpose: 'third_over', messages: msg286 }),
    err => err?.code === 'token_budget_exceeded' && err.usedTokens === 840,
  );
  assert.equal(providerCalls, 2);
});

test('F-5: resume inherits prior receipts (900 used + 286 blocked, 900 + 80 allowed) and avoids double counting with snapshot ledger', async t => {
  const rootDir = await makeTempDir(t);
  let providerCalls = 0;
  const ctx = await createDeliveryContext({
    rootDir,
    requirements: 'Resume budget check',
    budget: { maxTotalInputTokens: 1000 },
    resumeFrom: {
      priorReceipts: [
        { role: 'spec', purpose: 'prior_1', inputTokens: 900, outputTokens: 50, usageKnown: true },
      ],
    },
    llmForRole: () => ({
      async chat({ purpose }) {
        providerCalls += 1;
        return {
          content: 'ok',
          receipt: { role: 'spec', purpose, inputTokens: 70, outputTokens: 10, usageKnown: true },
        };
      },
    }),
  });
  t.after(() => cleanupDeliveryContext(ctx));

  const client = ctx.guardedLlm('spec');
  const msg286 = [{ role: 'user', content: makeExactTokenAscii(286) }];
  const msg80 = [{ role: 'user', content: makeExactTokenAscii(80) }];

  // Negative: 900 + 286 = 1186 > 1000 -> blocked before hitting provider.
  await assert.rejects(
    client.chat({ purpose: 'resume_over', messages: msg286 }),
    err => err?.code === 'token_budget_exceeded' && err.usedTokens === 900 && err.nextCallTokens === 286,
  );
  assert.equal(providerCalls, 0);

  // Positive: 900 + 80 = 980 <= 1000 -> allowed, settles exact 900 + 70 = 970.
  await client.chat({ purpose: 'resume_ok', messages: msg80 });
  assert.equal(providerCalls, 1);
  assert.equal(ctx.contextTelemetry.snapshot().totalEffectiveInputTokens, 970);

  // Second resume carrying BOTH greenfieldSnapshot (with tokenBudgetLedger) AND priorReceipts must not double count.
  const snapshot = captureStageSnapshot(ctx);
  const ctx2 = await createDeliveryContext({
    rootDir,
    requirements: 'Resume again',
    budget: { maxTotalInputTokens: 1000 },
    resumeFrom: {
      mode: 'resume_greenfield_gate',
      greenfieldSnapshot: snapshot,
      priorReceipts: [...ctx.allReceipts],
    },
    llmForRole: () => ({
      async chat({ purpose }) {
        providerCalls += 1;
        return { content: 'ok', receipt: { role: 'spec', purpose, inputTokens: 20, outputTokens: 5, usageKnown: true } };
      },
    }),
  });
  t.after(() => cleanupDeliveryContext(ctx2));
  assert.equal(ctx2.contextTelemetry.snapshot().totalEffectiveInputTokens, 970);
  await client.chat({ purpose: 'tiny_ok', messages: [{ role: 'user', content: 'hi' }] });
  const msg50 = [{ role: 'user', content: makeExactTokenAscii(50) }];
  await assert.rejects(
    ctx2.guardedLlm('spec').chat({ purpose: 'after_snapshot_over', messages: msg50 }),
    err => err?.code === 'token_budget_exceeded' && err.usedTokens === 970,
  );
});

test('F-6: concurrent calls pre-reserve atomically (two 566 blocked; two 400 allowed) and failure releases reservation without double billing', async t => {
  const rootDir = await makeTempDir(t);
  let releaseFirst;
  const firstInFlight = new Promise(resolve => { releaseFirst = resolve; });
  let startedCalls = 0;

  const ctx = await createDeliveryContext({
    rootDir,
    requirements: 'Concurrency & failure release',
    budget: { maxTotalInputTokens: 1000 },
    llmForRole: () => ({
      async chat({ purpose }) {
        startedCalls += 1;
        if (purpose === 'conc_1') {
          await firstInFlight;
          return { content: 'ok1', receipt: { role: 'review', purpose, inputTokens: 380, outputTokens: 20, usageKnown: true } };
        }
        return { content: 'ok', receipt: { role: 'review', purpose, inputTokens: 350, outputTokens: 20, usageKnown: true } };
      },
    }),
  });
  t.after(() => cleanupDeliveryContext(ctx));

  const client = ctx.guardedLlm('review');
  const msg566 = [{ role: 'user', content: makeExactTokenAscii(566) }];

  // Negative concurrent: two simultaneous 566-token calls with 1000 budget -> second immediately rejected!
  const p1 = client.chat({ purpose: 'conc_1', messages: msg566 });
  const p2 = client.chat({ purpose: 'conc_2', messages: msg566 });

  await assert.rejects(p2, err => err?.code === 'token_budget_exceeded' && err.reservedTokens === 566);
  assert.equal(startedCalls, 1, 'Second concurrent call must not reach provider');
  assert.equal(ctx.contextTelemetry.snapshot().reservedInputTokens, 566);

  releaseFirst();
  await p1;
  assert.equal(ctx.contextTelemetry.snapshot().reservedInputTokens, 0);
  assert.equal(ctx.contextTelemetry.snapshot().totalEffectiveInputTokens, 380);

  // After exact settlement (380), a follow-up 566-token call fits (380 + 566 = 946 <= 1000).
  await client.chat({ purpose: 'after_settle_ok', messages: msg566 });
  assert.equal(ctx.contextTelemetry.snapshot().totalEffectiveInputTokens, 730);

  // Positive concurrent: two simultaneous 400-token calls within 1000 budget both run concurrently.
  let concurrentPeak = 0;
  let active = 0;
  let unlockBoth;
  const barrier = new Promise(resolve => { unlockBoth = resolve; });
  const ctxPos = await createDeliveryContext({
    rootDir,
    requirements: 'Concurrent positive',
    budget: { maxTotalInputTokens: 1000 },
    llmForRole: () => ({
      async chat({ purpose }) {
        active += 1;
        concurrentPeak = Math.max(concurrentPeak, active);
        if (active === 2) unlockBoth();
        await barrier;
        active -= 1;
        return { content: 'ok', receipt: { role: 'review', purpose, inputTokens: 390, outputTokens: 10, usageKnown: true } };
      },
    }),
  });
  t.after(() => cleanupDeliveryContext(ctxPos));

  const msg400 = [{ role: 'user', content: makeExactTokenAscii(400) }];
  await Promise.all([
    ctxPos.guardedLlm('review').chat({ purpose: 'pos_1', messages: msg400 }),
    ctxPos.guardedLlm('review').chat({ purpose: 'pos_2', messages: msg400 }),
  ]);
  assert.equal(concurrentPeak, 2);
  assert.equal(ctxPos.contextTelemetry.snapshot().totalEffectiveInputTokens, 780);
  assert.equal(ctxPos.contextTelemetry.snapshot().reservedInputTokens, 0);

  // Failure releases reservation AND automatic transport retry does not double-bill.
  let retryAttempts = 0;
  const ctxFail = await createDeliveryContext({
    rootDir,
    requirements: 'Failure release & retry',
    budget: { maxTotalInputTokens: 1000 },
    llmForRole: () => ({
      async chat({ purpose }) {
        if (purpose === 'hard_fail') {
          const err = Object.assign(new Error('HTTP 500'), {
            httpStatus: 500,
            receipt: { role: 'spec', purpose, inputTokens: null, outputTokens: null, usageKnown: false, error: 'model_http' },
          });
          throw err;
        }
        if (purpose === 'transient_retry') {
          retryAttempts += 1;
          if (retryAttempts === 1) {
            throw new Error('socket reset', { cause: { code: 'ECONNRESET' } });
          }
          return { content: 'recovered', receipt: { role: 'spec', purpose, inputTokens: 450, outputTokens: 20, usageKnown: true } };
        }
        if (purpose === 'billed_error') {
          const err = Object.assign(new Error('credential_response'), {
            code: 'credential_response',
            transportRetriesHandled: true,
            receipt: { role: 'spec', purpose, inputTokens: 600, outputTokens: 10, usageKnown: true, error: 'credential_response' },
          });
          throw err;
        }
        return { content: 'ok', receipt: { role: 'spec', purpose, inputTokens: 450, outputTokens: 10, usageKnown: true } };
      },
    }),
  });
  t.after(() => cleanupDeliveryContext(ctxFail));

  const failClient = ctxFail.guardedLlm('spec');
  await assert.rejects(failClient.chat({ purpose: 'hard_fail', messages: msg566 }), /HTTP 500/u);
  assert.equal(ctxFail.contextTelemetry.snapshot().reservedInputTokens, 0);
  assert.equal(ctxFail.contextTelemetry.snapshot().totalEffectiveInputTokens, 0);

  // Transient retry: failed attempt releases 566, retry settles exact 450 (no double billing!).
  await failClient.chat({ purpose: 'transient_retry', messages: msg566 });
  assert.equal(retryAttempts, 2);
  assert.equal(ctxFail.contextTelemetry.snapshot().reservedInputTokens, 0);
  assert.equal(ctxFail.contextTelemetry.snapshot().totalEffectiveInputTokens, 450);

  // Remaining budget is 550, so a 500-token call succeeds.
  const msg500 = [{ role: 'user', content: makeExactTokenAscii(500) }];
  await failClient.chat({ purpose: 'after_retry_ok', messages: msg500 });
  assert.equal(ctxFail.contextTelemetry.snapshot().totalEffectiveInputTokens, 900);

  // Failed call WITH known provider-billed usage settles exact provider tokens (not dropped).
  const ctxBilledErr = await createDeliveryContext({
    rootDir,
    requirements: 'Billed error',
    budget: { maxTotalInputTokens: 1000 },
    llmForRole: () => ({
      async chat({ purpose }) {
        throw Object.assign(new Error('credential_response'), {
          code: 'credential_response',
          transportRetriesHandled: true,
          receipt: { role: 'spec', purpose, inputTokens: 650, outputTokens: 10, usageKnown: true, error: 'credential_response' },
        });
      },
    }),
  });
  t.after(() => cleanupDeliveryContext(ctxBilledErr));
  await assert.rejects(ctxBilledErr.guardedLlm('spec').chat({ purpose: 'billed_error', messages: msg566 }), /credential_response/u);
  assert.equal(ctxBilledErr.contextTelemetry.snapshot().totalEffectiveInputTokens, 650);
  await assert.rejects(
    ctxBilledErr.guardedLlm('spec').chat({ purpose: 'after_billed_err', messages: msg400 }),
    err => err?.code === 'token_budget_exceeded' && err.usedTokens === 650,
  );
});

test('F-7: mixed known and unknown usage never undercounts (both orders) and survives resume', async t => {
  const rootDir = await makeTempDir(t);
  const msg286 = [{ role: 'user', content: makeExactTokenAscii(286) }];
  const msg566 = [{ role: 'user', content: makeExactTokenAscii(566) }];
  const msg200 = [{ role: 'user', content: makeExactTokenAscii(200) }];

  // Order A: known (200) followed by unknown (est 566) => effective = 766.
  const ctxA = await createDeliveryContext({
    rootDir,
    requirements: 'Mixed usage A',
    budget: { maxTotalInputTokens: 1000 },
    llmForRole: () => ({
      async chat({ purpose }) {
        if (purpose === 'known_1') {
          return { content: 'k', receipt: { role: 'spec', purpose, inputTokens: 200, outputTokens: 20, usageKnown: true } };
        }
        if (purpose === 'unknown_2') {
          return { content: 'u', receipt: { role: 'spec', purpose, inputTokens: null, outputTokens: null, usageKnown: false } };
        }
        return { content: 'ok', receipt: { role: 'spec', purpose, inputTokens: 180, outputTokens: 10, usageKnown: true } };
      },
    }),
  });
  t.after(() => cleanupDeliveryContext(ctxA));

  const clientA = ctxA.guardedLlm('spec');
  await clientA.chat({ purpose: 'known_1', messages: msg286 });
  await clientA.chat({ purpose: 'unknown_2', messages: msg566 });
  assert.equal(ctxA.contextTelemetry.snapshot().totalActualInputTokens, 200);
  assert.equal(ctxA.contextTelemetry.snapshot().totalEffectiveInputTokens, 766);

  // Negative: 766 + 286 = 1052 > 1000 must reject (old bug saw totalActualInputTokens=200 and allowed it!).
  await assert.rejects(
    clientA.chat({ purpose: 'over_after_mixed', messages: msg286 }),
    err => err?.code === 'token_budget_exceeded' && err.usedTokens === 766,
  );
  // Positive: 766 + 200 = 966 <= 1000 succeeds.
  await clientA.chat({ purpose: 'fit_after_mixed', messages: msg200 });
  assert.equal(ctxA.contextTelemetry.snapshot().totalEffectiveInputTokens, 946);

  // Resume from ctxA.allReceipts alone must still remember the unknown-usage call's estimate (total 946)!
  const ctxAResumed = await createDeliveryContext({
    rootDir,
    requirements: 'Mixed usage A resumed',
    budget: { maxTotalInputTokens: 1000 },
    resumeFrom: { priorReceipts: [...ctxA.allReceipts] },
    llmForRole: () => ({ async chat() { return { content: 'ok', receipt: { role: 'spec', inputTokens: 10, outputTokens: 5, usageKnown: true } }; } }),
  });
  t.after(() => cleanupDeliveryContext(ctxAResumed));
  assert.equal(ctxAResumed.contextTelemetry.snapshot().totalEffectiveInputTokens, 946);
  await assert.rejects(
    ctxAResumed.guardedLlm('spec').chat({ purpose: 'resume_mixed_over', messages: msg200 }),
    err => err?.code === 'token_budget_exceeded' && err.usedTokens === 946,
  );

  // Order B: unknown (est 566) followed by known (200) => effective = 766.
  const ctxB = await createDeliveryContext({
    rootDir,
    requirements: 'Mixed usage B',
    budget: { maxTotalInputTokens: 1000 },
    llmForRole: () => ({
      async chat({ purpose }) {
        if (purpose === 'unknown_1') {
          return { content: 'u', receipt: { role: 'spec', purpose, inputTokens: null, outputTokens: null, usageKnown: false } };
        }
        return { content: 'k', receipt: { role: 'spec', purpose, inputTokens: 200, outputTokens: 20, usageKnown: true } };
      },
    }),
  });
  t.after(() => cleanupDeliveryContext(ctxB));
  await ctxB.guardedLlm('spec').chat({ purpose: 'unknown_1', messages: msg566 });
  await ctxB.guardedLlm('spec').chat({ purpose: 'known_2', messages: msg286 });
  assert.equal(ctxB.contextTelemetry.snapshot().totalEffectiveInputTokens, 766);
  await assert.rejects(
    ctxB.guardedLlm('spec').chat({ purpose: 'over_b', messages: msg286 }),
    err => err?.code === 'token_budget_exceeded' && err.usedTokens === 766,
  );
  await ctxB.guardedLlm('spec').chat({ purpose: 'fit_b', messages: msg200 });
});

function setInputCapForTest(t, value) {
  const previous = process.env.AGENTIC_MAX_TOTAL_INPUT_TOKENS;
  const set = cap => {
    if (cap === undefined) delete process.env.AGENTIC_MAX_TOTAL_INPUT_TOKENS;
    else process.env.AGENTIC_MAX_TOTAL_INPUT_TOKENS = String(cap);
  };
  set(value);
  t.after(() => set(previous));
}

test('F-8: default scaling is capped at 12M for both coding and verification', async t => {
  setInputCapForTest(t, undefined);
  const rootDir = await makeTempDir(t);
  const makeContext = async () => {
    const ctx = await createDeliveryContext({
      rootDir, requirements: 'Default budget scaling', budget: AGENTIC_BUDGET, runBrowser: true,
      llmForRole: () => ({ async chat() { throw new Error('No model expected'); } }),
    });
    t.after(() => cleanupDeliveryContext(ctx));
    return ctx;
  };
  const coding = await makeContext();
  assert.equal(coding.limits.maxTotalInputTokens, 2_000_000);
  allocateCodingBudget(coding, 20);
  assert.equal(coding.limits.maxTotalInputTokens, 9_600_000);
  allocateCodingBudget(coding, 40);
  assert.equal(coding.limits.maxTotalInputTokens, 12_000_000);
  const verification = await makeContext();
  verification.specResult = { spec: { sliceOutline: { journeys: Array.from({ length: 40 }, (_, i) => ({ id: 'J-' + i })) } } };
  allocateVerificationBudget(verification);
  assert.equal(verification.limits.maxTotalInputTokens, 12_000_000);
});

test('F-8: preserves baseline 2M maxTotalInputTokens and dynamic task/E2E expansion up to configured 6M', async t => {
  setInputCapForTest(t, 6_000_000);
  const rootDir = await makeTempDir(t);
  const ctx = await createDeliveryContext({
    rootDir,
    requirements: 'Dynamic budget scaling',
    budget: AGENTIC_BUDGET,
    llmForRole: () => ({ async chat() { return { content: 'ok', receipt: { role: 'spec', inputTokens: 10, outputTokens: 5, usageKnown: true } }; } }),
  });
  t.after(() => cleanupDeliveryContext(ctx));

  assert.equal(AGENTIC_BUDGET.maxTotalInputTokens, 2_000_000);
  assert.equal(ctx.limits.maxTotalInputTokens, 2_000_000);

  allocateCodingBudget(ctx, 5);
  assert.equal(ctx.limits.maxTotalInputTokens, 3_600_000);

  allocateCodingBudget(ctx, 20);
  assert.equal(ctx.limits.maxTotalInputTokens, 6_000_000);

  // E2E verification journey scaling up to 6M.
  const ctxE2e = await createDeliveryContext({
    rootDir,
    requirements: 'E2E scaling',
    budget: AGENTIC_BUDGET,
    runBrowser: true,
    llmForRole: () => ({ async chat() { return { content: 'ok', receipt: { role: 'verification', inputTokens: 10, outputTokens: 5, usageKnown: true } }; } }),
  });
  t.after(() => cleanupDeliveryContext(ctxE2e));
  ctxE2e.specResult = { spec: { sliceOutline: { journeys: Array.from({ length: 6 }, (_, i) => ({ id: `J-${i}` })) } } };
  allocateVerificationBudget(ctxE2e);
  assert.equal(ctxE2e.limits.maxTotalInputTokens, 3_750_000);

  ctxE2e.specResult = { spec: { sliceOutline: { journeys: Array.from({ length: 20 }, (_, i) => ({ id: `J-${i}` })) } } };
  allocateVerificationBudget(ctxE2e);
  assert.equal(ctxE2e.limits.maxTotalInputTokens, 6_000_000);

  // Explicit user override is never silently overridden by dynamic scaling.
  const ctxCustom = await createDeliveryContext({
    rootDir,
    requirements: 'Custom budget preserved',
    budget: { maxTotalInputTokens: 1000 },
    runBrowser: true,
    llmForRole: () => ({ async chat() { return { content: 'ok', receipt: { role: 'spec', inputTokens: 10, outputTokens: 5, usageKnown: true } }; } }),
  });
  t.after(() => cleanupDeliveryContext(ctxCustom));
  allocateCodingBudget(ctxCustom, 10);
  ctxCustom.specResult = { spec: { sliceOutline: { journeys: Array.from({ length: 10 }, (_, i) => ({ id: `J-${i}` })) } } };
  allocateVerificationBudget(ctxCustom);
  assert.equal(ctxCustom.limits.maxTotalInputTokens, 1000);
});
