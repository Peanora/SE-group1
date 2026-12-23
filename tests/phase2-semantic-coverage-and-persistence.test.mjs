import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectStore } from '../lib/core/store.mjs';
import { buildRunFactLedger, extractRequirementClauses } from '../lib/agentic/fact-store.mjs';
import { compactRequirementsPreservingClauses } from '../lib/agentic/requirement-compaction.mjs';
import { evaluateRequirementCoverage, renderRequirementCoverageMarkdown } from '../lib/agentic/requirement-coverage.mjs';
import { buildCoderUserPrompt } from '../lib/agentic/prompts/coder.mjs';
import { buildAcceptanceTestUserPrompt } from '../lib/agentic/prompts/acceptance.mjs';
import { buildConsolidatedAppendices, buildDeliverySummary } from '../lib/agentic/reports.mjs';
import { sealAgenticDeliveryArchive } from '../lib/agentic/delivery/archive.mjs';
import { readWebArchiveEntries } from '../lib/runtime/web-archive.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';
import { reviewCandidateAndTests } from '../lib/agentic/acceptance/review.mjs';
import { loadReviewSnapshot } from '../lib/agentic/review/snapshot-store.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { startServer } from '../server.mjs';

test('coverage reads structured design NFRs and keeps missing constraints visible', () => {
  const text = '6. 数据可靠性。重启后必须保留全部预约历史。\n必须禁止向外部服务上传个人照片。';
  const spec = {
    nonFunctionalRequirements: [
      {
        id: 'NFR-003',
        category: 'reliability',
        requirement: '重启后必须保留全部预约历史。',
        metric: '重启前后丢失 0 条。',
        testableClause: '逐条对比重启前后的数据。',
      },
    ],
  };
  const result = evaluateRequirementCoverage(text, { spec });
  assert.equal(result.totalTrackableClauses, 3);
  assert.deepEqual(result.clauses[0].matchedIds, ['NFR-003']);
  assert.equal(result.clauses[0].status, 'covered');
  assert.equal(result.clauses[1].status, 'covered');
  assert.deepEqual(
    result.uncoveredClauses.map(c => c.text),
    ['必须禁止向外部服务上传个人照片。'],
  );
  const absent = evaluateRequirementCoverage(text, {
    spec: { nonFunctionalRequirements: [{ id: 'NFR-003', category: 'reliability' }] },
  });
  assert.equal(absent.uncoveredCount, 3);
  const missing = evaluateRequirementCoverage('6. 重启后必须保留全部预约历史至少 30 天。', { spec });
  assert.deepEqual(missing.clauses[0].missingNumbers, ['30天']);
});

test('P1: ordinary natural-language business conditions are extracted, preserved under compaction, and coverage-checked against spec', () => {
  const filler = '背景说明：这是一个常规页面布局与文案展示描述，用于补充产品视觉氛围与示例说明。'.repeat(150);
  const plainCond1 = '超过 7 天未付款的订单自动关闭并退回库存。';
  const plainCond2 = '批量导出默认只导出当前筛选结果。';
  const plainCond3 = '修改绑定手机号后自动重新发送验证码。';
  const rawDoc = `${filler}\n\n## 业务流转说明\n${plainCond1}\n${plainCond2}\n${plainCond3}\n\n${filler}`;

  const clauses = extractRequirementClauses(rawDoc);
  const c1 = clauses.find(c => c.text.includes('超过 7 天未付款'));
  const c2 = clauses.find(c => c.text.includes('批量导出默认只导出当前筛选结果'));
  const c3 = clauses.find(c => c.text.includes('修改绑定手机号后自动重新发送验证码'));
  assert.equal(c1?.clauseType, 'condition');
  assert.equal(c1?.trackable, true);
  assert.equal(c2?.clauseType, 'condition');
  assert.equal(c2?.trackable, true);
  assert.equal(c3?.clauseType, 'condition');
  assert.equal(c3?.trackable, true);

  const compacted = compactRequirementsPreservingClauses(rawDoc, { maxChars: 2400, label: 'req' });
  assert.ok(compacted.length <= 2400);
  assert.ok(compacted.includes('超过 7 天未付款'), 'Plain condition 1 must survive compaction');
  assert.ok(compacted.includes('批量导出默认只导出当前筛选结果'), 'Plain condition 2 must survive compaction');
  assert.ok(compacted.includes('修改绑定手机号后自动重新发送验证码'), 'Plain condition 3 must survive compaction');

  const spec = {
    title: 'Order App',
    requirements: [
      { id: 'REQ-001', title: '订单超时关单', description: '未支付订单在 7 天后自动取消并恢复商品库存。' },
      { id: 'REQ-002', title: '手机号变更验证', description: '用户修改绑定手机号后重新发送短信验证码。' },
    ],
    apiRoutes: ['/api/orders'],
  };
  const coverage = evaluateRequirementCoverage(`${plainCond1}\n${plainCond2}\n${plainCond3}`, { spec });
  assert.equal(coverage.totalTrackableClauses, 3);
  assert.equal(coverage.coveredCount, 2);
  assert.equal(coverage.uncoveredCount, 1);
  assert.ok(coverage.uncoveredClauses[0].text.includes('批量导出默认只导出当前筛选结果'));

  // Missing concrete number degrades to partial instead of false covered.
  const driftCov = evaluateRequirementCoverage(plainCond1, {
    spec: { requirements: [{ id: 'REQ-001', title: '超时关单', description: '未支付订单自动取消并恢复库存。' }] },
  });
  assert.equal(driftCov.clauses[0].status, 'partial');
  assert.ok(driftCov.clauses[0].missingNumbers.includes('7天'));

  const md = renderRequirementCoverageMarkdown(coverage);
  assert.match(md, /原始需求条款覆盖核对/u);
  assert.match(md, /批量导出默认只导出当前筛选结果/u);

  // Uncovered natural-language clauses flow into coder prompt, acceptance prompt, fact ledger, and summary.
  const coderPrompt = buildCoderUserPrompt({ requirements: rawDoc, spec, requirementCoverage: coverage });
  assert.match(coderPrompt, /Uncovered Raw Business Conditions/u);
  assert.ok(coderPrompt.includes('批量导出默认只导出当前筛选结果'));

  const httpPrompt = buildAcceptanceTestUserPrompt({
    requirements: rawDoc,
    spec,
    requirementCoverage: coverage,
    candidateFiles: [{ path: 'src/app.mjs', content: 'export async function createApp() {}' }],
  });
  assert.match(httpPrompt, /Uncovered Raw Business Conditions/u);
  assert.ok(httpPrompt.includes('批量导出默认只导出当前筛选结果'));

  const ledger = buildRunFactLedger({
    projectId: 'p1',
    runId: 'r1',
    requirements: `${plainCond1}\n${plainCond2}`,
    spec,
    requirementCoverage: coverage,
  });
  const cond1Fact = ledger.facts.find(f => f.kind === 'source_clause' && f.payload.text.includes('超过 7 天'));
  const cond2Fact = ledger.facts.find(f => f.kind === 'source_clause' && f.payload.text.includes('批量导出'));
  assert.equal(cond1Fact?.payload.coverageStatus, 'covered');
  assert.deepEqual(cond1Fact?.links?.reqIds, ['REQ-001']);
  assert.equal(cond2Fact?.payload.coverageStatus, 'uncovered');

  const summary = buildDeliverySummary({ status: 'completed', spec, requirementCoverage: coverage });
  assert.equal(summary.requirements.rawClausesTotal, 3);
  assert.equal(summary.requirements.rawClausesUncovered, 1);
  assert.match(summary.markdown, /原始业务条款映射覆盖/u);
});

test('P3: compactTraces slims run payloads, GET /nodes/:nodeId hydrates single node, and delivery ZIP deduplicates appendices', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-p3-slim-'));
  const store = await new ProjectStore(dir).init();
  let app = null;
  t.after(async () => {
    if (app) await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const project = await store.create({ name: 'SlimApp', source: { filename: 'req.md', content: '支持列表查询。' } });
  const bigLogs = Array.from({ length: 80 }, (_, i) => ({ time: '2026-12-14T00:00:00Z', level: 'info', step: `s${i}`, message: `step log ${i}`, detail: 'verbose detail '.repeat(25) }));
  const bigCases = Array.from({ length: 40 }, (_, i) => ({ name: `[REQ-001] case ${i}`, passed: true, durationMs: 12, requestLog: [{ method: 'GET', path: `/api/items/${i}`, status: 200, durationMs: 5 }] }));
  const bigPromptIndex = Array.from({ length: 20 }, (_, i) => ({ callIndex: i + 1, purpose: `turn_${i + 1}`, time: '2026-12-14T00:00:00Z', model: 'gpt-test' }));
  project.runs.push({
    id: 'run-p3',
    projectId: project.id,
    status: 'completed',
    nodeTraces: {
      api_test: {
        nodeId: 'api_test',
        title: 'API 测试',
        status: 'passed',
        attempt: 1,
        summary: '40 passed / 0 failed',
        logs: bigLogs,
        promptIndex: bigPromptIndex,
        handoffToNext: { fromNode: 'api_test', toNode: 'e2e_test', summary: 'ok', nextPromptPreview: 'huge preview '.repeat(400) },
        testSuite: { kind: 'http', ok: true, passed: 40, failed: 0, cases: bigCases, logArtifact: 'http-log.txt', rawLog: 'raw '.repeat(1000) },
      },
    },
    artifacts: [
      { name: 'DELIVERY-SUMMARY.md', title: '总览', tier: 'summary', content: '# Summary\nPASS\n' },
      { name: 'http-log.txt', title: '日志', tier: 'evidence', content: 'raw '.repeat(1000) },
    ],
  });
  await store.save(project);

  app = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1', loadEnv: false });
  const fullRes = await (await fetch(`${app.url}/api/projects/${project.id}/runs/run-p3`)).text();
  const compactRes = await (await fetch(`${app.url}/api/projects/${project.id}/runs/run-p3?compactArtifacts=1&compactTraces=1`)).text();
  assert.ok(compactRes.length < fullRes.length * 0.25, `Expected compactTraces payload (${compactRes.length}) to be <25% of full (${fullRes.length})`);

  const compactRun = JSON.parse(compactRes).run;
  const compactApi = compactRun.nodeTraces.api_test;
  assert.equal(compactApi.traceCompacted, true);
  assert.equal(compactApi.logCount, 80);
  assert.equal(compactApi.promptCount, 20);
  assert.equal(compactApi.logs, undefined);
  assert.equal(compactApi.testSuite.passed, 40);
  assert.equal(compactApi.testSuite.caseCount, 40);
  assert.equal(compactApi.testSuite.casesOmitted, true);
  assert.deepEqual(compactApi.testSuite.cases, []);
  assert.equal(compactApi.handoffToNext.toNode, 'e2e_test');
  assert.equal(compactApi.handoffToNext.nextPromptPreview, undefined);

  const singleNode = await (await fetch(`${app.url}/api/projects/${project.id}/runs/run-p3/nodes/api_test`)).json();
  assert.equal(singleNode.nodeId, 'api_test');
  assert.equal(singleNode.trace.traceCompacted, false);
  assert.equal(singleNode.trace.logs.length, 80);
  assert.equal(singleNode.trace.testSuite.cases.length, 40);
  assert.equal(singleNode.trace.testSuite.rawLog, undefined);

  // Delivery ZIP deduplicates verbatim appendix copies while keeping all canonical paths and telemetry.
  const appFiles = [{ path: 'src/app.mjs', content: 'export async function createApp() { return { async handle() { return { status: 200, headers: {}, body: "ok" }; }, close() {} }; }\n' }];
  const httpCode = 'import test from "node:test"; import assert from "node:assert/strict"; test("ok", () => assert.ok(true));\n';
  const candidateCommit = 'a'.repeat(40);
  const sourceHash = computeSourceHash(appFiles);
  const bigPrd = `# PRD\n${'详细需求条款内容说明。'.repeat(600)}\n`;
  const bigSpec = `# Spec\n${'接口设计规格字段详情。'.repeat(600)}\n`;
  const bigRtm = `# RTM\n${'| REQ-001 | verified |\n'.repeat(300)}`;
  const bigInt = `# Integration\n${'- pass case\n'.repeat(300)}`;
  const bigRev = `# Review\n${'审查意见明细记录。'.repeat(400)}\n`;
  const bigPsp = `# PSP\n${'过程度量明细行。'.repeat(300)}\n`;
  const appendices = buildConsolidatedAppendices({
    spec: { title: 'SlimApp' },
    prdMarkdown: bigPrd,
    specMarkdown: bigSpec,
    rtmMarkdown: bigRtm,
    integrationMarkdown: bigInt,
    reviewMarkdown: bigRev,
    pspMarkdown: bigPsp,
    contextTelemetry: { callCount: 8, totalEstimatedInputTokens: 9000, totalActualInputTokens: 9200, totalCachedInputTokens: 4600, cacheHitRatio: 0.5, peakCallTokens: 2100, compactedCount: 1, shardedCalls: 0, duplicatePrefixRatio: 0.6 },
  });
  const sealed = await sealAgenticDeliveryArchive({
    projectId: project.id,
    runId: 'run-p3',
    requirements: '支持列表查询。',
    spec: { title: 'SlimApp', requirements: [] },
    taskPlan: { tasks: [] },
    files: appFiles,
    candidateCommit,
    prdMarkdown: bigPrd,
    specMarkdown: bigSpec,
    rtmMarkdown: bigRtm,
    integrationTestReportMarkdown: bigInt,
    reviewReportMarkdown: bigRev,
    pspPostmortemMarkdown: bigPsp,
    appendixRequirementsDesignMarkdown: appendices.requirementsDesign,
    appendixVerificationRtmMarkdown: appendices.verificationRtm,
    appendixReviewMetricsMarkdown: appendices.reviewMetrics,
    acceptance: {
      status: 'passed',
      routing: 'accepted',
      candidateCommit,
      sourceHash,
      evidenceIndex: '# Evidence\n',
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
        http: { ok: true, passed: 1, failed: 0, cases: [{ name: 'ok', passed: true }] },
        browserSuite: { ok: true, skipped: true, passed: 0, failed: 0, cases: [] },
      },
      review: { verdict: 'pass', openBlockingIssues: 0, advisories: [], summary: 'ok' },
    },
  });

  const { entries } = readWebArchiveEntries(sealed.zipBytes);
  assert.equal(entries.get('delivery/prd.md')?.content, bigPrd);
  assert.equal(entries.get('docs/rtm-matrix.md')?.content, bigRtm);
  const zipAppA = entries.get('docs/appendix-requirements-design.md')?.content || '';
  const zipAppB = entries.get('docs/appendix-verification-rtm.md')?.content || '';
  const zipAppC = entries.get('docs/appendix-review-metrics.md')?.content || '';
  assert.ok(zipAppA.length < bigPrd.length * 0.25, 'ZIP Appendix A should be a compact SHA-256 index, not a verbatim duplicate');
  assert.match(zipAppA, /\.\.\/delivery\/prd\.md/u);
  assert.match(zipAppB, /\.\/rtm-matrix\.md/u);
  assert.match(zipAppC, /上下文预算与 Token 治理遥测/u);
  assert.ok(zipAppC.length < bigRev.length * 0.35);
});

test('P4: persisted review snapshots support cross-process resume, cross-run parentRunId iteration, and fail-closed corruption handling', async t => {
  const reviewDataDir = await mkdtemp(path.join(os.tmpdir(), 'tf-p4-rev-snap-'));
  t.after(() => rm(reviewDataDir, { recursive: true, force: true }));

  const baseFiles = [
    { path: 'src/db.mjs', content: 'export function list() {\n  return [{ id: 1 }];\n}\n' },
    { path: 'src/app.mjs', content: 'import { list } from "./db.mjs";\nexport function run() {\n  return list();\n}\n' },
    { path: 'public/unchanged.js', content: 'export const keep = "STATIC_UNCHANGED_MODULE";\n' },
  ];
  const editedFiles = [
    baseFiles[0],
    { path: 'src/app.mjs', content: 'import { list } from "./db.mjs";\nexport function run() {\n  return list().slice(0, 5);\n}\n' },
    baseFiles[2],
  ];
  const httpCode = 'import test from "node:test"; test("ok", () => {});\n';
  const passExec = {
    allPassed: true,
    sourceUnchanged: true,
    terminationConfirmed: true,
    http: { ok: true, passed: 1, failed: 0, cases: [{ name: 'ok', passed: true }], failures: [] },
    browserSuite: { ok: true, skipped: true, passed: 0, failed: 0, cases: [], failures: [] },
  };
  const passLlm = {
    async chat() {
      return { content: JSON.stringify({ verdict: 'pass', summary: 'Clean', issues: [] }) };
    },
  };

  // 1. Initial full review on run-parent persists content-addressed snapshot.
  const first = await reviewCandidateAndTests({
    llm: passLlm,
    requirements: 'List items',
    candidateFiles: baseFiles,
    httpTestCode: httpCode,
    browserTestCode: '',
    executionResult: passExec,
    candidateCommit: '1'.repeat(40),
    sourceHash: computeSourceHash(baseFiles),
    tracer: createPipelineTracer(),
    reviewDataDir,
    reviewIdentity: { runId: 'run-parent', reviewId: 'run-parent/1' },
  });
  assert.equal(first.verdict, 'pass');
  assert.equal(first.reviewScope.mode, 'full');

  // 2. Cross-process resume of same runId with a brand-new tracer restores persisted snapshot -> incremental!
  const resumed = await reviewCandidateAndTests({
    llm: passLlm,
    requirements: 'List items',
    candidateFiles: editedFiles,
    httpTestCode: httpCode,
    browserTestCode: '',
    executionResult: passExec,
    candidateCommit: '2'.repeat(40),
    sourceHash: computeSourceHash(editedFiles),
    tracer: createPipelineTracer(),
    reviewDataDir,
    reviewIdentity: { runId: 'run-parent', reviewId: 'run-parent/2' },
  });
  assert.equal(resumed.reviewScope.mode, 'incremental');
  assert.equal(resumed.reviewScope.baselineSource, 'persisted_run');
  assert.deepEqual(resumed.reviewScope.changedPaths, ['src/app.mjs']);

  // 3. Cross-run iteration child (new runId + parentRunId + brand-new tracer) reuses accepted parent snapshot!
  const childEdited = [
    baseFiles[0],
    { path: 'src/app.mjs', content: 'import { list } from "./db.mjs";\nexport function run() {\n  return list().slice(0, 10);\n}\n' },
    baseFiles[2],
  ];
  const iterated = await reviewCandidateAndTests({
    llm: passLlm,
    requirements: 'List top 10 items',
    candidateFiles: childEdited,
    httpTestCode: httpCode,
    browserTestCode: '',
    executionResult: passExec,
    candidateCommit: '3'.repeat(40),
    sourceHash: computeSourceHash(childEdited),
    tracer: createPipelineTracer(),
    reviewDataDir,
    reviewIdentity: { runId: 'run-child-iterate', parentRunId: 'run-parent', reviewId: 'run-child-iterate/1' },
  });
  assert.equal(iterated.reviewScope.mode, 'incremental');
  assert.equal(iterated.reviewScope.baselineSource, 'parent_run');
  assert.deepEqual(iterated.reviewScope.changedPaths, ['src/app.mjs']);
  assert.match(iterated.reportMarkdown, /基线来源 parent_run/u);

  // 4. Failed parent run is NEVER reused by a child run (fail-closed to full).
  const failLlm = {
    async chat() {
      return { content: JSON.stringify({ verdict: 'fail', summary: 'Bug', issues: [{ category: 'code_defect', severity: 'blocking', key: 'b1', title: 'Bug', detail: 'bad', target: 'src/app.mjs' }] }) };
    },
  };
  await reviewCandidateAndTests({
    llm: failLlm,
    requirements: 'List items',
    candidateFiles: baseFiles,
    httpTestCode: httpCode,
    browserTestCode: '',
    executionResult: passExec,
    candidateCommit: '4'.repeat(40),
    sourceHash: computeSourceHash(baseFiles),
    tracer: createPipelineTracer(),
    reviewDataDir,
    reviewIdentity: { runId: 'run-failed-parent', reviewId: 'run-failed-parent/1' },
  });
  const childOfFailed = await loadReviewSnapshot(reviewDataDir, { runId: 'run-new-child', parentRunId: 'run-failed-parent' });
  assert.equal(childOfFailed, null);

  // 5. Tampered blob on disk fails closed and safely falls back to full review.
  const blobsRoot = path.join(reviewDataDir, 'review-snapshots', 'blobs');
  const firstBucket = (await readdir(blobsRoot))[0];
  const firstBlob = (await readdir(path.join(blobsRoot, firstBucket)))[0];
  await writeFile(path.join(blobsRoot, firstBucket, firstBlob), 'CORRUPTED_BYTES', 'utf8');
  const corrupted = await loadReviewSnapshot(reviewDataDir, { runId: 'run-parent' });
  assert.equal(corrupted, null);
});

test('P2 resilience: llm.mjs retries transient HTTP 429 rate-limit using Retry-After but fails fast on insufficient_quota', async () => {
  const { createAgenticLlm } = await import('../lib/agentic/llm.mjs');
  let transientCalls = 0;
  const transientLlm = createAgenticLlm({
    config: { baseUrl: 'https://api.example.com/v1', model: 'gpt-test', apiKey: 'sk-test' },
    fetchImpl: async () => {
      transientCalls += 1;
      if (transientCalls === 1) {
        return new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Rate limit reached for TPM' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '0' },
        });
      }
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const okRes = await transientLlm.chat({ messages: [{ role: 'user', content: 'hi' }], role: 'coding', purpose: 'retry_429' });
  assert.equal(transientCalls, 2);
  assert.equal(okRes.receipt.transportAttempts, 2);

  let quotaCalls = 0;
  const quotaLlm = createAgenticLlm({
    config: { baseUrl: 'https://api.example.com/v1', model: 'gpt-test', apiKey: 'sk-test' },
    fetchImpl: async () => {
      quotaCalls += 1;
      return new Response(JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '0' },
      });
    },
  });
  await assert.rejects(() => quotaLlm.chat({ messages: [{ role: 'user', content: 'hi' }], role: 'coding', purpose: 'quota_429' }), err => err?.httpStatus === 429);
  assert.equal(quotaCalls, 1, 'Quota exhaustion 429 must fail fast without retrying');
});

test('Matrix ID extraction recognizes structured leading prefixes without matching prose mentions or substrings', async () => {
  const { extractCaseIds } = await import('../lib/agentic/reports/matrix-verification.mjs');
  const leading = extractCaseIds({ name: 'TM-010 [REQ-004] [REQ-006] 正选取消报名，候补第1位自动转正' });
  assert.deepEqual(leading.matrixIds, ['TM-010']);
  assert.deepEqual(leading.reqIds, ['REQ-004', 'REQ-006']);

  const colonPrefix = extractCaseIds({ name: 'TM-011: [REQ-004] 无候补用户时名额释放' });
  assert.deepEqual(colonPrefix.matrixIds, ['TM-011']);
  assert.deepEqual(colonPrefix.reqIds, ['REQ-004']);

  const proseOnly = extractCaseIds({ name: '[REQ-001][TM-0020] mentions TM-002 and REQ-002 in prose' });
  assert.deepEqual(proseOnly.matrixIds, ['TM-0020']);
  assert.deepEqual(proseOnly.reqIds, ['REQ-001']);

  const bareProse = extractCaseIds({ name: 'Notes index mentions REQ-002 and TM-010' });
  assert.deepEqual(bareProse.matrixIds, []);
  assert.deepEqual(bareProse.reqIds, []);
});

test('Release quality gate does not deadlock on non-remediable NFR disclaimers when the linked test passed', async () => {
  const { appendNfrRowsToRtm } = await import('../lib/agentic/design-review.mjs');
  const { buildIntegrationTestReport, buildRtmMatrix } = await import('../lib/agentic/reports.mjs');
  const spec = {
    title: 'Event Reg',
    requirements: [{ id: 'REQ-001', prdId: 'PRD-001', title: 'Register', priority: 'P0' }],
    nonFunctionalRequirements: [
      { id: 'NFR-003', category: 'performance', requirement: '并发安全', testableClause: '高并发抢报下正选名额严禁超限' },
    ],
  };
  const testPlan = {
    testMatrix: [
      { id: 'TM-001', reqId: 'REQ-001', viewport: 'api', inputType: 'positive', scenario: '正常报名' },
      { id: 'TM-016', reqId: 'NFR-003', viewport: 'api', inputType: 'boundary', scenario: '模拟并发抢报' },
    ],
  };
  const attempts = [{
    attemptId: 'attempt-1',
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
    http: {
      ok: true,
      passed: 2,
      failed: 0,
      cases: [
        { name: '[REQ-001] [TM-001] 正常报名', passed: true, recordedRequests: 2, requestDurationsMs: [12, 15] },
        { name: '[REQ-001] [TM-016] 并发抢报一致性', passed: true, recordedRequests: 6, requestDurationsMs: [20, 22] },
      ],
    },
    browser: { ok: true, skipped: false, passed: 1, failed: 0, cases: [{ name: '[REQ-001] ui', project: 'desktop', passed: true }] },
    review: { verdict: 'pass', openBlockingIssues: 0 },
  }];
  const baseRtm = buildRtmMatrix({
    spec,
    tasks: [{ id: 'T1', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] }],
    candidateFiles: [{ path: 'src/app.mjs' }],
    testPlan,
    attempts,
    review: { verdict: 'pass', openBlockingIssues: 0 },
  });
  const rtm = appendNfrRowsToRtm(baseRtm, { spec, testPlan, attempts });
  assert.equal(rtm.nfrRows[0].status, 'untested', 'RTM still honestly annotates non-remediable NFR disclaimer');

  const integration = buildIntegrationTestReport({
    spec,
    testPlan,
    rtm,
    attempts,
    review: { verdict: 'pass', openBlockingIssues: 0 },
    releaseVerification: {
      status: 'checks_passed',
      coldStart: { passed: true, skipped: false, httpStatus: 200, exitCode: 0, terminationConfirmed: true },
      http: { ok: true, passed: 2, failed: 0 },
      browserSuite: { ok: true, passed: 1, failed: 0 },
    },
  });
  assert.equal(integration.exitCriteria.p0_verified, true);
  assert.equal(integration.overallPassed, true);
});

test('extractRequirementClauses treats colon-terminated list lead-in intros as context while keeping numbered child rules mandatory', () => {
  const doc = [
    '## 业务约束',
    '为了让系统具备严谨性，以下规则必须在任何情况下严格成立，绝不允许绕过：',
    '1. 账户余额绝不允许扣成负数。',
    '2. 同一笔任务奖励不得重复领取。',
  ].join('\n');
  const clauses = extractRequirementClauses(doc);
  assert.equal(clauses.length, 3);
  assert.equal(clauses[0].clauseType, 'context');
  assert.equal(clauses[0].trackable, false);
  assert.equal(clauses[1].clauseType, 'mandatory');
  assert.equal(clauses[1].trackable, true);
  assert.equal(clauses[2].clauseType, 'mandatory');
  assert.equal(clauses[2].trackable, true);
});
