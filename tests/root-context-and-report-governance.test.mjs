import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectStore } from '../lib/core/store.mjs';
import { compactRunForWire, projectDetailForApi } from '../lib/core/run-projection.mjs';
import { buildRunFactLedger, extractRequirementClauses, queryRunFacts } from '../lib/agentic/fact-store.mjs';
import {
  CONTEXT_BUDGETS,
  compactRequirementsPreservingClauses,
  createContextTelemetry,
  estimateMessagesTokens,
} from '../lib/agentic/context-budget.mjs';
import { createAgenticLlm, summarizeReceipts } from '../lib/agentic/llm.mjs';
import { buildCoderUserPrompt } from '../lib/agentic/prompts/coder.mjs';
import { buildAcceptanceTestUserPrompt } from '../lib/agentic/prompts/acceptance.mjs';
import { buildMeetingCritiqueMessages, buildMeetingModeratorMessages, buildMeetingSeatMessages, MEETING_SEATS } from '../lib/agentic/prompts/meeting.mjs';
import { buildSpecMessages } from '../lib/agentic/prompts/spec.mjs';
import { buildPmPlanMessages } from '../lib/agentic/prompts/planning.mjs';
import { buildDesignReviewMessages } from '../lib/agentic/prompts/design-review.mjs';
import { buildReviewMessages } from '../lib/agentic/prompts/review.mjs';
import { caseEvidence } from '../lib/agentic/acceptance/playwright-evidence.mjs';
import { compactPlaywrightMessages, verifyAndHeal } from '../lib/agentic/acceptance/playwright-agents.mjs';
import { dispatchCoderToolCall } from '../lib/agentic/coder/tool-handlers.mjs';
import { runCodingStageLoop } from '../lib/agentic/coder/stage-loop.mjs';
import { compactCoderMessages } from '../lib/agentic/coder/workspace.mjs';
import { compactBrownfieldMessages } from '../lib/agentic/brownfield.mjs';
import { runAgenticAcceptance } from '../lib/agentic/acceptance.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { buildDeliverySummary } from '../lib/agentic/reports.mjs';
import { createPreviewAndArchiveHandlers } from '../lib/agentic/delivery/preview-service.mjs';
import { sealAgenticDeliveryArchive } from '../lib/agentic/delivery/archive.mjs';
import { executeBrownfieldNode } from '../lib/agentic/workflow/brownfield-nodes.mjs';
import { startServer } from '../server.mjs';

function makeMiddleRuleDocument() {
  const filler = '背景说明：这是一个常规页面布局与文案展示描述，用于补充产品视觉氛围与示例说明。'.repeat(160);
  return `${filler}\n\n## 核心业务权限规则\n只有申请人能撤回尚未审批的申请。\n\n${filler}`;
}

test('P0: semantic-safe requirement compaction preserves mandatory middle clauses across coder, acceptance, review, and Playwright', () => {
  const doc = makeMiddleRuleDocument();
  const rule = '只有申请人能撤回尚未审批的申请';
  assert.ok(doc.length > 9000);

  const clauses = extractRequirementClauses(doc);
  assert.ok(clauses.some(c => c.mandatory && c.position === 'middle' && c.text.includes(rule)));

  const compacted = compactRequirementsPreservingClauses(doc, { maxChars: 2400, label: 'req' });
  assert.ok(compacted.length <= 2400);
  assert.ok(compacted.includes(rule), 'Direct compaction must preserve middle mandatory clause');

  const coderPrompt = buildCoderUserPrompt({ requirements: doc });
  assert.ok(coderPrompt.includes(rule), 'Coder prompt must retain middle mandatory clause');

  const httpPrompt = buildAcceptanceTestUserPrompt({
    requirements: doc,
    spec: { requirements: [], apiRoutes: ['/api/applications'] },
    candidateFiles: [{ path: 'src/app.mjs', content: 'export async function createApp() {}' }],
  });
  assert.ok(httpPrompt.includes(rule), 'HTTP acceptance prompt must retain middle mandatory clause');

  const reviewShardMsgs = buildReviewMessages({
    requirements: doc,
    candidateFiles: [
      { path: 'src/a.mjs', content: 'export const a = 1;\n'.repeat(1200) },
      { path: 'src/b.mjs', content: 'export const b = 2;\n'.repeat(1200) },
    ],
    executionResult: { http: {}, browserSuite: {} },
    shard: { shardIndex: 2, totalShards: 2, files: [{ path: 'src/b.mjs', content: 'export const b = 2;' }] },
  });
  assert.ok(reviewShardMsgs[1].content.includes(rule), 'Follow-up review shard must retain middle mandatory clause');

  const pwEvidence = caseEvidence({ requirements: doc, candidateFiles: [] }, { name: 'withdraw flow', steps: [] });
  assert.ok(pwEvidence.includes(rule), 'Playwright caseEvidence must retain middle mandatory clause');
});

test('P1: meeting, spec, planning, design_review, and brownfield prompts enforce CONTEXT_BUDGETS and preserve mandatory clauses', () => {
  const hugeDoc = makeMiddleRuleDocument() + '\n' + '补充说明文本。'.repeat(2500);
  const rule = '只有申请人能撤回尚未审批的申请';

  const seatMsgs = buildMeetingSeatMessages({ seat: MEETING_SEATS[0], requirements: hugeDoc });
  assert.ok(estimateMessagesTokens(seatMsgs) <= CONTEXT_BUDGETS.meeting + 500);
  assert.ok(seatMsgs[1].content.includes(rule));

  const critiqueMsgs = buildMeetingCritiqueMessages({
    seat: MEETING_SEATS[0],
    ownOutput: { stanceSummary: 'ok' },
    peerOutputs: [{ seatId: 'architect', title: '架构师', stanceSummary: 's', proposals: [{ topic: 't', detail: '详'.repeat(12_000) }], risksAndQuestions: [], nonGoals: [] }],
    sourceSegments: [{ id: 'SRC-01', text: hugeDoc }],
  });
  assert.ok(JSON.parse(critiqueMsgs[1].content));

  const modMsgs = buildMeetingModeratorMessages({
    requirements: hugeDoc,
    sourceSegments: [{ id: 'SRC-01', text: hugeDoc }],
    seatOutputs: [{ seatId: 'architect', title: '架构师', stanceSummary: 's', proposals: [{ topic: 't', detail: '详'.repeat(8000) }], risksAndQuestions: [], nonGoals: [] }],
  });
  assert.ok(JSON.parse(modMsgs[1].content).rawRequirements.includes(rule));

  const specMsgs = buildSpecMessages({ requirements: hugeDoc });
  assert.ok(estimateMessagesTokens(specMsgs) <= CONTEXT_BUDGETS.spec + 500);
  assert.ok(specMsgs[1].content.includes(rule));

  const planMsgs = buildPmPlanMessages({
    requirements: hugeDoc,
    spec: { title: 'Test', requirements: [{ id: 'REQ-001', title: 'Withdraw', description: rule }] },
  });
  assert.ok(estimateMessagesTokens(planMsgs) <= CONTEXT_BUDGETS.planning + 500);
  assert.ok(planMsgs[1].content.includes(rule));

  const drMsgs = buildDesignReviewMessages({
    requirements: hugeDoc,
    spec: { title: 'Test', requirements: [{ id: 'REQ-001', title: 'Withdraw', description: rule }] },
    taskPlan: { architecture: { overview: 'ok' }, tasks: [{ id: 'TASK-001', title: 'T', description: 'd'.repeat(5000), writePaths: ['src/app.mjs'] }] },
  });
  assert.ok(JSON.parse(drMsgs[1].content).rawRequirements.includes(rule));

  const bfMsgs = [
    { role: 'system', content: 'brownfield' },
    { role: 'user', content: 'task' },
    ...Array.from({ length: 12 }, (_, idx) => ([
      { role: 'assistant', content: 'plan '.repeat(400), tool_calls: [{ id: `bf-${idx}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: `src/f${idx}.mjs`, content: 'x'.repeat(8000) }) } }] },
      { role: 'tool', tool_call_id: `bf-${idx}`, content: JSON.stringify({ ok: false, command: 'npm test', exitCode: 1, stdout: 'log '.repeat(4000), stderr: 'err '.repeat(1000) }) },
    ])).flat(),
  ];
  const bfCompacted = compactBrownfieldMessages(bfMsgs);
  assert.ok(estimateMessagesTokens(bfCompacted) < estimateMessagesTokens(bfMsgs) * 0.5);
  assert.equal(bfCompacted.length, bfMsgs.length);
});

test('P1: llm.mjs + telemetry track cached_tokens and cacheHitRatio and surface them in DELIVERY-SUMMARY.md', async () => {
  const llm = createAgenticLlm({
    config: { baseUrl: 'https://api.example.com/v1', model: 'gpt-test', apiKey: 'sk-test' },
    fetchImpl: async () => new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }],
      usage: { prompt_tokens: 10_000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 7_500 } },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  const res = await llm.chat({ messages: [{ role: 'user', content: 'hello' }], role: 'coding', purpose: 'turn_1' });
  assert.equal(res.receipt.cachedInputTokens, 7500);
  assert.equal(res.usage.cachedInputTokens, 7500);

  const usage = summarizeReceipts([res.receipt]);
  assert.equal(usage.cachedInputTokens, 7500);

  const tel = createContextTelemetry();
  tel.record({
    purpose: 'turn_1',
    estimatedInputTokens: 9800,
    actualInputTokens: 10_000,
    cachedInputTokens: 7_500,
  });
  const snap = tel.snapshot();
  assert.equal(snap.totalCachedInputTokens, 7500);
  assert.equal(snap.cacheHitRatio, 0.75);

  const summary = buildDeliverySummary({
    status: 'completed',
    spec: { title: 'Cache Demo' },
    usage,
    durationMs: 12_000,
    contextTelemetry: snap,
  });
  assert.equal(summary.governance.cachedInputTokens, 7500);
  assert.equal(summary.governance.cacheHitRatio, 0.75);
  assert.match(summary.markdown, /缓存命中 `7500` \/ 75%/u);
});

test('P1: read_file caps huge files, grep_search and query_facts work, and progress-aware stall guards stop thrashing', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'tf-tool-cap-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await import('node:fs/promises').then(fs => fs.mkdir(path.join(workspace, 'src'), { recursive: true }));
  const bigFile = Array.from({ length: 500 }, (_, i) => `export const line_${i + 1} = "val_${i + 1}";`).join('\n');
  await writeFile(path.join(workspace, 'src', 'app.mjs'), bigFile, 'utf8');

  const baseCtx = {
    workspace,
    requirements: '## 权限规则\n只有申请人能撤回尚未审批的申请。',
    spec: { requirements: [{ id: 'REQ-001', title: '撤回申请', description: '只有申请人能撤回尚未审批的申请' }] },
    taskPlan: { tasks: [{ id: 'TASK-001', title: '实现撤回', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] }] },
    testPlan: { testMatrix: [{ id: 'TM-001', reqId: 'REQ-001', scenario: '申请人撤回', expectedResult: '200' }] },
  };
  const stageState = { writePaths: null, requireFullSelfCheck: true };

  const readRes = await dispatchCoderToolCall(baseCtx, { name: 'read_file', arguments: { path: 'src/app.mjs' } }, {}, stageState);
  assert.equal(readRes.output.ok, true);
  assert.equal(readRes.output.truncated, true);
  assert.equal(readRes.output.totalLines, 500);
  assert.ok(readRes.output.endLine <= 240);
  assert.equal(readRes.output.nextStartLine, readRes.output.endLine + 1);

  const grepRes = await dispatchCoderToolCall(baseCtx, { name: 'grep_search', arguments: { pattern: 'line_420' } }, {}, stageState);
  assert.equal(grepRes.output.ok, true);
  assert.equal(grepRes.output.matches.length, 1);
  assert.equal(grepRes.output.matches[0].line, 420);

  const factRes = await dispatchCoderToolCall(baseCtx, { name: 'query_facts', arguments: { reqIds: ['REQ-001'] } }, {}, stageState);
  assert.equal(factRes.output.ok, true);
  assert.ok(factRes.output.facts.some(f => f.factId === 'REQ-001'));
  assert.ok(factRes.output.facts.some(f => f.factId === 'TM-001'));

  // Progress-aware stall guard stops after 2 identical same-source self-check failures (and keeps messages[1] immutable).
  const seenPrompts = [];
  let checkSeq = 0;
  const loopCtx = {
    ...baseCtx,
    turns: 0,
    maxTurns: 10,
    attempt: 1,
    combinedSignal: new AbortController().signal,
    onProgress: () => {},
    toolLog: [],
    selfCheckHistory: [],
    executeSelfCheck: async () => {
      checkSeq += 1;
      return { ok: false, sourceHash: 'same-hash', syntax: { ok: true, errors: [] }, tests: { ok: false, failed: 1, failures: [{ name: 't1', message: 'boom' }] }, smoke: { ok: true } };
    },
    wrappedChat: async ({ messages }) => {
      seenPrompts.push(messages[1].content);
      return {
        content: '',
        toolCalls: [{ id: `c_${checkSeq + 1}`, name: 'run_self_check', argumentsText: '{}', arguments: {} }],
        receipt: { inputTokens: 100, outputTokens: 20 },
      };
    },
  };
  const outcome = await runCodingStageLoop(loopCtx, { stageMaxTurns: 8, requireFullSelfCheck: true });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /without code change/u);
  assert.equal(checkSeq, 2);
  assert.equal(seenPrompts[0], seenPrompts[1], 'Initial assignment prefix must stay byte-immutable for prompt caching');

  // compactCoderMessages preserves prefix & enforces token budget.
  const hugeToolMsgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'brief' },
    ...Array.from({ length: 10 }, (_, idx) => ([
      { role: 'assistant', content: 'reasoning '.repeat(500), tool_calls: [{ id: `t${idx}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: `src/x${idx}.mjs`, content: 'z'.repeat(7000) }) } }] },
      { role: 'tool', tool_call_id: `t${idx}`, content: JSON.stringify({ ok: true, path: `src/x${idx}.mjs`, content: 'q'.repeat(7000) }) },
    ])).flat(),
  ];
  const compactedCoder = compactCoderMessages(hugeToolMsgs);
  assert.equal(compactedCoder[1].content, 'brief');
  assert.ok(estimateMessagesTokens(compactedCoder) <= CONTEXT_BUDGETS.coder_turn);
});

test('P1: Playwright compaction bounds messages[1] & rejected drafts, and healer stops on stagnant failure line', async () => {
  const pwMsgs = [
    { role: 'system', content: 'pw' },
    { role: 'user', content: makeMiddleRuleDocument() + '\n' + 'extra '.repeat(4000) },
    { role: 'assistant', tool_calls: [{ id: 'g1', type: 'function', function: { name: 'generator_write_test', arguments: JSON.stringify({ code: 'test();\n'.repeat(1000) }) } }] },
    { role: 'tool', tool_call_id: 'g1', content: 'Tool rejected this draft: bad' },
    { role: 'assistant', tool_calls: [{ id: 'g2', type: 'function', function: { name: 'browser_snapshot', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'g2', content: '### Snapshot\n' + 'node '.repeat(6000) },
    { role: 'assistant', tool_calls: [{ id: 'g3', type: 'function', function: { name: 'browser_click', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'g3', content: 'clicked' },
  ];
  const compacted = compactPlaywrightMessages(pwMsgs);
  assert.ok(compacted[1].content.includes('只有申请人能撤回尚未审批的申请'));
  assert.match(compacted[2].tool_calls[0].function.arguments, /omitted/u);
  assert.ok(estimateMessagesTokens(compacted) <= CONTEXT_BUDGETS.playwright);

  // Healer stops early when 2 consecutive heals stay stuck on the same failing line & signal.
  let healCalls = 0;
  const baseSpec = 'import { test, expect } from "./fixtures.mjs";\ntest("case1", async ({ page }) => {\n  await page.getByTestId("a").click();\n  await expect(page.getByTestId("out")).toHaveText("ok");\n});';
  const session = {
    async write() {},
    async runCase() {
      return { project: 'desktop', stdout: '  > 3 |   await page.getByTestId("a").click();\nError: locator timeout', stderr: '', snapshot: '', completed: {}, detached: true };
    },
    tools() {
      return [{ type: 'function', function: { name: 'generator_write_test', parameters: { properties: { code: {} } } } }];
    },
    async journal() { return '# Steps\n'; },
  };
  await assert.rejects(
    () => verifyAndHeal(
      session,
      {
        requirements: 'Click a',
        candidateFiles: [],
        repairNotes: [],
        applicationFailures: [],
        sourceHash: 'abc',
        chat: async () => {
          healCalls += 1;
          const patched = baseSpec.replace('getByTestId("a")', `getByTestId("a_retry_${healCalls}")`);
          return {
            content: '',
            finishReason: 'tool_calls',
            toolCalls: [{ id: `h${healCalls}`, name: 'generator_write_test', arguments: { code: patched }, argumentsText: JSON.stringify({ code: patched }) }],
          };
        },
      },
      { name: 'case1', file: 'tests/case-1.spec.mjs' },
      baseSpec,
    ),
    err => err?.code === 'playwright_inconclusive' && /no forward progress/u.test(err.message),
  );
  assert.equal(healCalls, 2, 'Healer should stop after 2 stagnant rounds instead of burning all 4 rounds');
});

test('P1: default single-agent review switches to incremental mode on larger repos with relatedContracts and >50% token savings', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-inc-review-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const pad = '  // deterministic source body line for realistic multi-module size\n'.repeat(180);
  const candidateFiles = [
    { path: 'src/db.mjs', content: `export function listItems() {\n${pad}  return [{ id: 1 }];\n}\n` },
    { path: 'src/app.mjs', content: `import { listItems } from './db.mjs';\nexport async function createApp() {\n  return { async handle(req) { if (req.path === '/api/items') return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: listItems() }) }; return { status: 200, headers: { 'content-type': 'text/html' }, body: '<h1>ok</h1>' }; }, close() {} };\n}\n` },
    { path: 'public/unrelated.js', content: `export const unrelatedMarker = "UNRELATED_MODULE";\n${pad}` },
  ];
  const makeHttpScript = route => [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { requestJson } from "./harness.mjs";',
    'test("items", async () => {',
    `  const res = await requestJson("${route}");`,
    '  assert.equal(res.status, 200);',
    '  assert.ok(Array.isArray(res.json.items));',
    '});',
  ].join('\n');

  const reviewPayloads = [];
  let verCount = 0;
  const llm = {
    async chat({ role, messages }) {
      if (role === 'verification') {
        verCount += 1;
        return { content: JSON.stringify({ httpTestCode: makeHttpScript(verCount === 1 ? '/api/typo' : '/api/items') }) };
      }
      const parsed = JSON.parse(messages[1].content);
      reviewPayloads.push({ tokens: estimateMessagesTokens(messages), payload: parsed });
      const first = reviewPayloads.length === 1;
      return {
        content: JSON.stringify({
          verdict: first ? 'fail' : 'pass',
          summary: first ? 'Route typo' : 'Passed',
          issues: first
            ? [{ category: 'verification_gap', severity: 'blocking', key: 'typo', title: 'Route typo', detail: 'Use /api/items', target: 'http.test.mjs' }]
            : [],
        }),
      };
    },
  };
  const startRuntime = async ({ workspace }) => {
    const mod = await import(`file://${path.join(workspace, 'src', 'app.mjs').replaceAll('\\', '/')}?v=${Date.now()}`);
    const app = await mod.createApp({ databasePath: ':memory:' });
    const httpMod = await import('node:http');
    const srv = httpMod.createServer(async (req, res) => {
      const out = await app.handle({ method: req.method, path: req.url, headers: req.headers, body: '' });
      res.writeHead(out.status, out.headers);
      res.end(out.body);
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    return {
      url: `http://127.0.0.1:${addr.port}`,
      pid: process.pid,
      async stop() {
        await new Promise(resolve => srv.close(resolve));
        app.close();
        return { status: 'stopped', exitCode: 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true };
      },
    };
  };

  const tracer = createPipelineTracer();
  const res = await runAgenticAcceptance({
    llm,
    requirements: 'List items via /api/items',
    candidateFiles,
    candidateCommit: 'c'.repeat(40),
    rootDir,
    startRuntime,
    runBrowser: false,
    parallelReviewSeats: false,
    tracer,
  });
  assert.equal(res.status, 'passed', res.error);
  assert.equal(reviewPayloads.length, 2);
  assert.equal(reviewPayloads[0].payload.reviewScope.mode, 'full');
  assert.equal(reviewPayloads[1].payload.reviewScope.mode, 'incremental');
  assert.ok(reviewPayloads[1].tokens < reviewPayloads[0].tokens * 0.5, 'Incremental default review should cut round-2 tokens by >50%');
  assert.doesNotMatch(JSON.stringify(reviewPayloads[1].payload), /UNRELATED_MODULE/u);
});

test('P0: archive re-verification failure synchronizes DELIVERY-SUMMARY, integration-test-report, Appendix B, RELEASE-RECEIPT, and SQLite facts', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-reverify-sync-'));
  const store = await new ProjectStore(dir).init();
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const project = await store.create({ name: 'SyncCheck', source: { filename: 'req.md', content: '只有管理员可以删除。' } });
  const appFiles = [{ path: 'src/app.mjs', content: 'export async function createApp() { return { async handle() { return { status: 200, headers: { "content-type": "text/html" }, body: "<h1>ok</h1>" }; }, close() {} }; }\n' }];
  const httpCode = 'import test from "node:test"; import assert from "node:assert/strict"; import { requestJson } from "./harness.mjs"; test("[REQ-001] ok", async () => { const r = await requestJson("/"); assert.equal(r.status, 200); });\n';
  const candidateCommit = 'a'.repeat(40);
  const { computeSourceHash } = await import('../lib/agentic/coder/workspace.mjs');
  const sourceHash = computeSourceHash(appFiles);
  const sealed = await sealAgenticDeliveryArchive({
    projectId: project.id,
    runId: 'run-sync-1',
    requirements: '只有管理员可以删除。',
    spec: { title: 'SyncCheck', requirements: [{ id: 'REQ-001', title: 'Home' }] },
    taskPlan: { tasks: [] },
    files: appFiles,
    candidateCommit,
    acceptance: {
      status: 'passed',
      routing: 'accepted',
      candidateCommit,
      sourceHash,
      evidenceIndex: '# Evidence Index\n',
      scripts: {
        httpTestCode: httpCode,
        browserTestCode: '',
        browserTitles: [],
        httpHash: createHash('sha256').update(httpCode).digest('hex'),
        browserHash: createHash('sha256').update('').digest('hex'),
      },
      execution: {
        terminationConfirmed: true,
        sourceUnchanged: true,
        http: { ok: true, passed: 1, failed: 0, cases: [{ name: '[REQ-001] ok', passed: true }] },
        browserSuite: { ok: true, skipped: true, passed: 0, failed: 0, cases: [] },
      },
      review: { verdict: 'pass', openBlockingIssues: 0, advisories: [], summary: 'ok' },
    },
  });
  const zipPath = path.join(dir, 'run-sync-1.zip');
  await writeFile(zipPath, sealed.zipBytes);

  const run = {
    id: 'run-sync-1',
    projectId: project.id,
    status: 'completed',
    spec: { title: 'SyncCheck', requirements: [{ id: 'REQ-001', title: 'Home' }] },
    rtm: { rows: [{ reqId: 'REQ-001', priority: 'P0', status: 'verified' }], summary: { totalReqs: 1, verifiedCount: 1 } },
    stages: [{ id: 'export', status: 'succeeded' }],
    events: [],
    nodeTraces: createPipelineTracer().snapshot(),
    artifacts: [
      { name: 'rtm-matrix.md', title: 'RTM', tier: 'evidence', content: '# RTM\n- REQ-001 verified\n' },
      { name: 'appendix-verification-rtm.md', title: '附录 B', tier: 'appendix', content: '# 附录 B\n旧结论 PASS\n' },
      { name: 'DELIVERY-SUMMARY.md', title: '总览', tier: 'summary', content: '# Summary\nPASS\n' },
    ],
    automaticDelivery: {
      status: 'completed',
      phase: 'completed',
      delivery: { sha256: sealed.sha256, bytes: sealed.bytes, candidateCommit, sourceHash, manifest: sealed.manifest },
      releaseVerification: { status: 'checks_passed', coldStart: { passed: true }, http: { ok: true, passed: 1, failed: 0 } },
      attempts: [{ attemptId: 'att-1', candidateCommit, sourceHash, selfCheck: { ok: true }, http: { ok: true, passed: 1, failed: 0 }, browser: { skipped: true }, review: { verdict: 'pass', openBlockingIssues: 0 } }],
      usage: { calls: 2, inputTokens: 1000, outputTokens: 100, unknownUsageCalls: 0 },
      durationMs: 5000,
    },
  };
  project.runs.push(run);
  await store.save(project);

  const handlers = createPreviewAndArchiveHandlers({
    store,
    verifyingRuns: new Set(),
    activeRuns: new Map(),
    scratchWorkDir: path.join(dir, 'scratch'),
    executable: null,
    startRuntime: async () => {
      const httpMod = await import('node:http');
      const srv = httpMod.createServer((_req, res) => { res.writeHead(500); res.end('reverify failure'); });
      await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
      return {
        url: `http://127.0.0.1:${srv.address().port}`,
        pid: process.pid,
        async stop() {
          await new Promise(resolve => srv.close(resolve));
          return { status: 'stopped', exitCode: 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true };
        },
      };
    },
    runBrowser: false,
    coldStartCheck: false,
    archivePaths: () => ({ zip: zipPath, report: path.join(dir, 'nonexistent-report.json') }),
    persistRunState: async (pid, rid, patch, mutator) => {
      const { run: target } = store.getRun(pid, rid);
      target.status = patch.status;
      Object.assign(target.automaticDelivery, patch);
      mutator(target, new Date().toISOString());
      await store.save(store.get(pid));
    },
  });

  const rv = await handlers.verifyArchive(project, run);
  assert.equal(rv.status, 'checks_failed');

  const updated = store.getRun(project.id, run.id).run;
  assert.equal(updated.deliverySummary.verdict, 'failed');
  assert.equal(updated.releaseReceipt.verdict, 'failed');
  assert.equal(updated.releaseReceipt.reverified, true);

  const summaryArt = updated.artifacts.find(a => a.name === 'DELIVERY-SUMMARY.md' && !a.versionOf);
  const appendixB = updated.artifacts.find(a => a.name === 'appendix-verification-rtm.md' && !a.versionOf);
  const receiptArt = updated.artifacts.find(a => a.name === 'RELEASE-RECEIPT.json' && !a.versionOf);
  assert.match(summaryArt.content, /FAIL/u);
  assert.doesNotMatch(appendixB.content, /旧结论 PASS/u);
  assert.match(appendixB.content, /未通过|FAIL|checks_failed/iu);
  assert.equal(JSON.parse(receiptArt.content).verdict, 'failed');

  await assert.rejects(() => handlers.download(project, updated), err => err?.status === 409);

  const facts = store.queryRunFacts({ projectId: project.id, runId: run.id, kind: 'version' });
  assert.equal(facts.length, 1);
  assert.equal(facts[0].payload.releaseVerificationStatus, 'checks_failed');
});

test('P1/P2: content-addressed blob store deduplicates artifacts on disk, slims project/run HTTP payloads, and serves lazy blobs + facts', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-blobs-api-'));
  const store = await new ProjectStore(dir).init();
  let app = null;
  let restartedStore = null;
  t.after(async () => {
    if (app) await app.close();
    restartedStore?.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const bigReport = `# Giant Appendix\n${'详细过程记录内容行。'.repeat(2500)}\n`;
  const rawLog = `=== HTTP LOG ===\n${'GET /api/items 200\n'.repeat(1200)}`;
  const project = await store.create({ name: 'BlobTest', source: { filename: 'req.md', content: '必须校验权限。' } });
  const makeRun = id => ({
    id,
    projectId: project.id,
    status: 'completed',
    createdAt: id === 'run-1' ? '2026-12-13T10:00:00.000Z' : '2026-12-14T10:00:00.000Z',
    updatedAt: '2026-12-14T10:00:00.000Z',
    deliverySummary: { verdict: 'passed', headline: 'ok', gates: [] },
    nodeTraces: {
      api_test: { nodeId: 'api_test', status: 'passed', testSuite: { logArtifact: 'http-test-log-r1.txt', passed: 5, failed: 0, rawLog } },
    },
    artifacts: [
      { name: 'DELIVERY-SUMMARY.md', title: '总览', tier: 'summary', content: '# Summary\nPASS\n' },
      { name: 'appendix-requirements-design.md', title: '附录 A', tier: 'appendix', content: bigReport },
      { name: 'http-test-log-r1.txt', title: '日志', tier: 'evidence', content: rawLog },
    ],
  });
  project.runs.push(makeRun('run-1'), makeRun('run-2'));
  await store.save(project);
  const ledger = buildRunFactLedger({ projectId: project.id, runId: 'run-2', requirements: '必须校验权限。' });
  store.replaceRunFacts(project.id, 'run-2', ledger.facts);
  assert.ok(queryRunFacts(ledger, { kinds: ['source_clause'] }).length >= 1);

  // Disk run.json is dehydrated (no inline giant bodies, no duplicated rawLog).
  const onDiskRun1 = JSON.parse(await readFile(store.runPath(project.id, 'run-1'), 'utf8'));
  assert.equal(onDiskRun1.artifacts[1].content, undefined);
  assert.ok(onDiskRun1.artifacts[1].blobRef);
  assert.equal(onDiskRun1.nodeTraces.api_test.testSuite.rawLog, undefined);
  assert.equal(onDiskRun1.nodeTraces.api_test.testSuite.rawLogRef, 'http-test-log-r1.txt');
  assert.ok(JSON.stringify(onDiskRun1).length < bigReport.length * 0.25);

  // Restarted store still reads blobs transparently and projects compact API payloads cleanly.
  restartedStore = await new ProjectStore(dir).init();
  const restartedRun = restartedStore.getRun(project.id, 'run-2').run;
  const compactWire = await compactRunForWire(restartedRun, restartedStore.blobs);
  assert.match(compactWire.artifacts.find(a => a.name === 'DELIVERY-SUMMARY.md').content, /PASS/u);
  assert.equal(compactWire.artifacts.find(a => a.name === 'appendix-requirements-design.md').content, undefined);
  assert.equal(compactWire.artifacts.find(a => a.name === 'appendix-requirements-design.md').contentOmitted, true);

  const compactProj = projectDetailForApi(restartedStore.get(project.id), { compact: true });
  assert.equal(compactProj.runs[0].summaryOnly, true);
  assert.equal(compactProj.runs[1].summaryOnly, true);

  // HTTP server endpoints: compact project, compactArtifacts run, lazy blob artifact, facts API.
  app = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1', loadEnv: false });
  const baseUrl = app.url;

  const projJson = await (await fetch(`${baseUrl}/api/projects/${project.id}?compact=1`)).json();
  assert.equal(projJson.project.runs.length, 2);
  assert.equal(projJson.project.runs[0].summaryOnly, true);

  const runCompactJson = await (await fetch(`${baseUrl}/api/projects/${project.id}/runs/run-2?compactArtifacts=1`)).json();
  assert.equal(runCompactJson.run.artifacts.find(a => a.name === 'appendix-requirements-design.md').content, undefined);

  const runLegacyJson = await (await fetch(`${baseUrl}/api/projects/${project.id}/runs/run-2`)).json();
  assert.equal(runLegacyJson.run.artifacts.find(a => a.name === 'appendix-requirements-design.md').content, bigReport);

  const artText = await (await fetch(`${baseUrl}/api/projects/${project.id}/runs/run-2/artifacts/appendix-requirements-design.md`)).text();
  assert.equal(artText, bigReport);

  const factsJson = await (await fetch(`${baseUrl}/api/projects/${project.id}/runs/run-2/facts?kind=source_clause`)).json();
  assert.ok(factsJson.total >= 1);
  assert.match(factsJson.facts[0].payload.text, /必须校验权限/u);
});

test('P0: Brownfield release node projects complete 1+3 appendices, RELEASE-RECEIPT.json, contextTelemetry, and SQLite facts', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-release-'));
  const store = await new ProjectStore(dir).init();
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const project = await store.create({ name: 'BrownfieldApp', source: { filename: 'req.md', content: '必须保留既有登录会话兼容。' } });
  const tracer = createPipelineTracer();
  tracer.startNode('coding');
  tracer.finishNode('coding', { summary: 'done' });
  tracer.startNode('api_test');
  tracer.finishNode('api_test', { summary: 'tests passed' });
  tracer.startNode('review');
  tracer.finishNode('review', { summary: 'review passed' });
  tracer.startNode('release');
  tracer.registerArtifact({ nodeId: 'spec', name: 'spec.md', title: '规格', content: '# Spec\nREQ-001' });

  const contextTelemetry = createContextTelemetry();
  contextTelemetry.record({ purpose: 'brownfield_turn_1', estimatedInputTokens: 4000, actualInputTokens: 4100, cachedInputTokens: 2050 });
  const commitSha = 'b'.repeat(40);
  const testResult = {
    ok: true,
    command: 'npm test',
    exitCode: 0,
    durationMs: 120,
    commitSha,
    treeSha: 'd'.repeat(40),
    worktreeDirty: false,
    actualExecuted: true,
    environment: { platform: process.platform, arch: process.arch, nodeVersion: process.version },
  };
  const run = {
    id: 'bf-run-1',
    projectId: project.id,
    executionMode: 'brownfield',
    status: 'running',
    gitBranch: 'taskflow/bf-run-1',
    worktreePath: dir,
    baseCommitSha: '0'.repeat(40),
    brownfieldState: {
      headCommitSha: commitSha,
      baseCommitSha: '0'.repeat(40),
      testResult,
    },
    workflowGraph: {
      executionMode: 'brownfield',
      nodes: [
        { id: 'coding', enabled: true },
        { id: 'api_test', enabled: true },
        { id: 'e2e_test', enabled: false },
        { id: 'review', enabled: true },
        { id: 'release', enabled: true },
      ],
    },
  };
  const state = {
    spec: { title: 'BrownfieldApp', requirements: [{ id: 'REQ-001', title: '兼容登录', description: '必须保留既有登录会话兼容。' }] },
    brownfield: {
      worktreePath: dir,
      baseCommitSha: '0'.repeat(40),
      headCommitSha: commitSha,
      branchName: 'taskflow/bf-run-1',
      diff: { changedFiles: ['src/auth.mjs'], statSummary: '1 file changed', patch: '+ok' },
      testResult,
    },
    review: { verdict: 'pass', openBlockingIssues: 0, candidateCommit: commitSha, testCommitSha: commitSha, reportMarkdown: '# Review\nPASS' },
  };

  await executeBrownfieldNode('release', { id: 'release', title: '发布' }, {
    projectId: project.id,
    runId: run.id,
    project,
    run,
    graph: run.workflowGraph,
    state,
    requirements: '必须保留既有登录会话兼容。',
    tracer,
    receipts: [{ inputTokens: 4100, outputTokens: 300, cachedInputTokens: 2050 }],
    store,
    contextTelemetry,
    inspectWorktree: async () => ({
      exists: true,
      isGitRepo: true,
      headCommitSha: commitSha,
      treeSha: 'd'.repeat(40),
      dirty: false,
      expectedCommand: 'npm test',
      diff: state.brownfield.diff,
    }),
  });

  const names = new Set(tracer.listArtifacts().map(a => a.name));
  assert.ok(names.has('DELIVERY-SUMMARY.md'));
  assert.ok(names.has('appendix-requirements-design.md'));
  assert.ok(names.has('appendix-verification-rtm.md'));
  assert.ok(names.has('appendix-review-metrics.md'));
  assert.ok(names.has('RELEASE-RECEIPT.json'));
  assert.equal(run.releaseReceipt.verdict, 'passed');
  assert.equal(run.deliverySummary.governance.cachedInputTokens, 2050);

  const facts = store.queryRunFacts({ projectId: project.id, runId: run.id, kind: 'requirement' });
  assert.ok(facts.some(f => f.factId === 'REQ-001'));
});
