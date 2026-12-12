import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { minimalEnv } from '../lib/runtime/managed-process.mjs';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { createAgenticLlm } from '../lib/agentic/llm.mjs';
import { assessTaskComplexity, normalizeComplexityTrack } from '../lib/agentic/complexity-router.mjs';
import { loadEnv } from '../server.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BENCHMARK_DIR = path.resolve(THIS_DIR, '..', 'examples', 'eval-benchmarks');

import { deliveryCounts, firstFailure } from '../lib/agentic/acceptance/outcomes.mjs';

export const ABLATION_PRESETS = Object.freeze({
  full: Object.freeze({
    name: 'full',
    label: '全开配置',
    designReview: true,
    review: true,
    e2eTest: true,
  }),
  no_design_review: Object.freeze({
    name: 'no_design_review',
    label: '关闭前置设计评审 (design_review=off)',
    designReview: false,
    review: true,
    e2eTest: true,
  }),
  no_review: Object.freeze({
    name: 'no_review',
    label: '关闭独立审查 (review=off)',
    designReview: true,
    review: false,
    e2eTest: true,
  }),
  no_e2e_test: Object.freeze({
    name: 'no_e2e_test',
    label: '关闭端到端浏览器测试 (e2e_test=off)',
    designReview: true,
    review: true,
    e2eTest: false,
  }),
});

export const DEFAULT_ABLATION_NAMES = Object.freeze(Object.keys(ABLATION_PRESETS));

function extractRequirementIds(markdown) {
  const matches = String(markdown || '').match(/\bREQ-\d{3,}\b/gu) || [];
  return [...new Set(matches)].sort();
}

export async function loadBenchmarks(benchmarkDir = DEFAULT_BENCHMARK_DIR) {
  const manifestPath = path.join(benchmarkDir, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const items = [];
  for (const entry of manifest.benchmarks || []) {
    const reqPath = path.join(benchmarkDir, entry.requirementsFile);
    const requirements = await readFile(reqPath, 'utf8');
    const changeRequirements = entry.changeRequirementsFile
      ? await readFile(path.join(benchmarkDir, entry.changeRequirementsFile), 'utf8')
      : null;
    items.push({
      id: entry.id,
      title: entry.title,
      scaleTier: entry.scaleTier,
      expectedFileRange: entry.expectedFileRange,
      changeScenario: entry.changeScenario,
      requirementsPath: reqPath,
      requirements,
      requirementIds: extractRequirementIds(requirements),
      changeRequirements,
    });
  }
  return items;
}

export function buildAblationWorkflowGraph(projectId, preset) {
  const graph = createDefaultWorkflowGraphDraft({
    projectId,
    executionMode: 'greenfield',
    requirePrdApproval: false,
  });
  for (const node of graph.nodes) {
    if (node.id === 'design_review') node.enabled = Boolean(preset.designReview);
    if (node.id === 'review') node.enabled = Boolean(preset.review);
    if (node.id === 'e2e_test') node.enabled = Boolean(preset.e2eTest);
  }
  return graph;
}

function isReceiptUsageUnknown(receipt) {
  return !Number.isSafeInteger(receipt?.inputTokens)
    || !Number.isSafeInteger(receipt?.outputTokens)
    || receipt?.usageKnown === false;
}

function summarizeUnknownUsage(result) {
  const receipts = Array.isArray(result.receipts) ? result.receipts : [];
  const receiptUnknown = receipts.filter(isReceiptUsageUnknown).length;
  const usage = result.usage || {};
  const unknownUsageCalls = Number.isInteger(usage.unknownUsageCalls)
    ? Math.max(usage.unknownUsageCalls, receiptUnknown)
    : receiptUnknown;
  const totalModelCalls = Number.isInteger(usage.calls) ? usage.calls : receipts.length;
  const tokensMissing = totalModelCalls > 0
    && (!Number.isSafeInteger(usage.inputTokens) || !Number.isSafeInteger(usage.outputTokens));
  const hasUnknown = unknownUsageCalls > 0 || tokensMissing;
  return {
    totalModelCalls,
    unknownUsageCalls,
    inputTokens: hasUnknown ? 'unknown' : (usage.inputTokens ?? 0),
    outputTokens: hasUnknown ? 'unknown' : (usage.outputTokens ?? 0),
  };
}

function countSkippedFlag(value) {
  if (Number.isInteger(value) && value >= 0) return value;
  return value === true ? 1 : 0;
}

function extractSuiteCounts(suite, fallbackStatus = null) {
  const src = suite || {};
  const status = src.status ?? (src.skipped === true ? 'skipped' : fallbackStatus);
  const skipped = countSkippedFlag(src.skipped) || (status === 'skipped' ? 1 : 0);
  const failed = Number.isInteger(src.failed) ? src.failed : 0;
  const passed = status === 'skipped' ? 0 : (Number.isInteger(src.passed) ? src.passed : 0);
  return { passed, failed, skipped };
}

function extractUnitCounts(selfCheck) {
  const src = selfCheck || {};
  const skipped = countSkippedFlag(src.testsSkipped) || (src.testsStatus === 'skipped' ? 1 : 0);
  const failed = Number.isInteger(src.testsFailed) ? src.testsFailed : 0;
  const passed = src.testsStatus === 'skipped' ? 0 : (Number.isInteger(src.testsPassed) ? src.testsPassed : 0);
  return { passed, failed, skipped };
}

function extractReviewAggregates(attempts, result) {
  let verifiedBlockingDefects = 0;
  let unverifiedDegradedCount = 0;
  for (const attempt of attempts) {
    const rev = attempt?.review || {};
    const issues = Array.isArray(rev.issues) ? rev.issues : [];
    if (Number.isInteger(rev.metrics?.verifiedBlockingDefects)) {
      verifiedBlockingDefects += rev.metrics.verifiedBlockingDefects;
    } else {
      verifiedBlockingDefects += issues.filter(
        i => i?.severity === 'blocking' && i?.verificationStatus === 'verified',
      ).length;
    }
    if (Number.isInteger(rev.metrics?.unverifiedDegradedCount)) {
      unverifiedDegradedCount += rev.metrics.unverifiedDegradedCount;
    } else {
      unverifiedDegradedCount += issues.filter(i => i?.verificationStatus === 'unverified_degraded').length;
    }
  }
  const reworkConverged = attempts.length <= 1 ? 'not_applicable' : result.status === 'completed';
  const stalled = attempts.some(a => a?.routing === 'stalled' || a?.status === 'stalled')
    || /\bstalled\b/iu.test(String(result.error || ''));
  return { verifiedBlockingDefects, unverifiedDegradedCount, reworkConverged, stalled };
}

function applyReceiptToNodeMetrics(metrics, receipt, nodeTraces) {
  const bucket = receipt?.phase || (receipt?.purpose?.startsWith('design_review_') ? 'design_review' : (receipt?.role || 'unknown'));
  metrics[bucket] ??= { status: 'unknown', durationMs: 0, calls: 0 };
  metrics[bucket].calls += 1;
  if (metrics[bucket].durationMs === null) metrics[bucket].durationMs = 0;
  if (Number.isFinite(receipt?.durationMs) && !nodeTraces?.[bucket]) {
    metrics[bucket].durationMs += receipt.durationMs;
  }
}

function extractNodeMetrics(result) {
  const nodeTraces = result.nodeTraces || {};
  const metrics = {};
  for (const [nodeId, trace] of Object.entries(nodeTraces)) {
    metrics[nodeId] = {
      status: trace?.status ?? 'unknown',
      durationMs: Number.isFinite(trace?.durationMs) ? trace.durationMs : null,
      calls: 0,
    };
  }
  for (const receipt of result.receipts || []) {
    applyReceiptToNodeMetrics(metrics, receipt, nodeTraces);
  }
  if (!result.receipts?.length) {
    for (const [id, trace] of Object.entries(nodeTraces)) {
      if (Number.isInteger(trace.nodeMetrics?.calls)) metrics[id].calls = trace.nodeMetrics.calls;
    }
  }
  return metrics;
}

function recordObservedSkip(metrics, nodeId, skipped) {
  if (skipped && (!metrics[nodeId] || !metrics[nodeId].calls)) {
    metrics[nodeId] = { status: 'skipped', durationMs: metrics[nodeId]?.durationMs ?? null, calls: 0 };
  }
}

function extractReleaseSummary(result) {
  const coldStart = result.releaseVerification?.coldStart;
  const coldStartStatus = coldStart?.status ?? (coldStart?.skipped ? 'skipped' : null);
  return {
    zipSha256: result.delivery?.sha256 || null,
    archiveVerificationStatus: result.releaseVerification?.status || null,
    coldStartStatus,
    releaseGateStatus: result.releaseGate?.status || null,
    releaseGateWarnings: result.releaseGate?.warnings || [],
  };
}

function extractRoutingMetrics(result) {
  const assessment = result.complexityAssessment;
  return {
    complexityTier: result.executionTrack ?? assessment?.selectedTier ?? null,
    complexityScore: assessment?.score ?? null,
    codingMode: result.actualCodingMode ?? result.codingMode ?? assessment?.codingMode ?? null,
    maxTotalCalls: result.budgetLimits?.maxTotalCalls ?? assessment?.budget?.maxTotalCalls ?? null,
  };
}

function extractObservedSuites(lastAttempt, nodeMetrics) {
  recordObservedSkip(nodeMetrics, 'review', lastAttempt.review?.verdict === 'skipped');
  recordObservedSkip(nodeMetrics, 'e2e_test', lastAttempt.browser?.skipped === true || lastAttempt.browser?.status === 'skipped');
  return {
    unitTests: extractUnitCounts(lastAttempt.selfCheck),
    httpTests: extractSuiteCounts(lastAttempt.http, nodeMetrics.api_test?.status),
    e2eTests: extractSuiteCounts(lastAttempt.browser, nodeMetrics.e2e_test?.status),
  };
}

function archivedSelfCheck(suite) {
  return suite && { testsPassed: suite.passed, testsFailed: suite.failed };
}

// Old exports may contain only the last node snapshots. Never infer earlier
// candidates from a round number, which also included local coding recoveries.
function archivedAttempt(traces) {
  const { coding, api_test: api, e2e_test: browser } = traces;
  const binding = [api, browser].find(t => t?.inputContext?.candidateCommit)?.inputContext;
  const partialRecoveries = coding?.logs?.filter(l => l.category === 'task_recovery').length ?? 0;
  const candidates = [];
  if (binding) candidates.push({
    candidateCommit: binding.candidateCommit, sourceHash: binding.sourceHash,
    http: api?.testSuite, browser: browser?.testSuite,
    selfCheck: archivedSelfCheck(coding?.testSuite),
    routedBy: api?.status === 'failed' ? 'api_test' : browser?.status === 'failed' ? 'e2e_test' : undefined,
    status: 'archived',
  });
  return { candidates, partialRecoveries };
}

export function extractRunMetrics({ result, benchmark, preset, mode, elapsedMs }) {
  const archived = !result.attempts?.length && result.nodeTraces?.coding;
  const { candidates: attempts, partialRecoveries } = archived
    ? archivedAttempt(result.nodeTraces) : deliveryCounts(result.attempts);
  const lastAttempt = attempts.at(-1) || {};
  const usage = summarizeUnknownUsage(result);
  const reviewAgg = extractReviewAggregates(attempts, result);
  const succeeded = result.status === 'completed';
  const nodeMetrics = extractNodeMetrics(result);
  return {
    runId: result.runId || `${mode}-${benchmark.id}-${preset.name}`,
    mode,
    caseId: benchmark.id,
    scaleTier: benchmark.scaleTier,
    ...extractRoutingMetrics(result),
    ablation: preset.name,
    ablationSwitches: {
      designReview: preset.designReview,
      review: preset.review,
      e2eTest: preset.e2eTest,
    },
    status: succeeded ? 'succeeded' : 'failed',
    failedPhase: succeeded ? null : (result.phase || 'unknown'),
    durationMs: Number.isFinite(result.durationMs) ? result.durationMs : elapsedMs,
    ...usage,
    nodeMetrics,
    attemptsCount: attempts.length, partialRecoveries, firstFailure: firstFailure(attempts),
    ...(archived && { attemptsSource: 'last_node_snapshot' }),
    ...extractObservedSuites(lastAttempt, nodeMetrics),
    ...extractReleaseSummary(result),
    ...reviewAgg,
    error: result.error || null,
  };
}

function formatTestTriplet(triplet) {
  return `${triplet.passed}/${triplet.failed}/${triplet.skipped}`;
}

export function renderEvaluationMarkdown(report) {
  const lines = [
    '# Taskflow 流程基准与消融评测报告',
    '',
    `- 生成时间：\`${report.generatedAt}\``,
    `- 执行模式：\`${report.mode}\`（${report.mode === 'live' ? '真实模型实测' : '离线 Mock 演练'}）`,
    `- 评测组数：\`${report.results.length}\``,
    '',
    '| 用例 | 档位 | 消融配置 | 状态 | 失败阶段 | 耗时(ms) | 总调用 | 未知用量调用 | Input/Output Tokens | 轮次 | 单测(P/F/S) | HTTP(P/F/S) | E2E(P/F/S) | 核实阻塞缺陷 | 降级未核实 | 返工收敛 | Stalled |',
    '| --- | --- | --- | --- | --- | ---: | ---: | ---: | --- | ---: | --- | --- | --- | ---: | ---: | --- | --- |',
  ];
  for (const row of report.results) {
    lines.push([
      '',
      row.caseId,
      row.scaleTier,
      row.ablation,
      row.status,
      row.failedPhase || '—',
      String(row.durationMs),
      String(row.totalModelCalls),
      String(row.unknownUsageCalls),
      `${row.inputTokens}/${row.outputTokens}`,
      String(row.attemptsCount),
      formatTestTriplet(row.unitTests),
      formatTestTriplet(row.httpTests),
      formatTestTriplet(row.e2eTests),
      String(row.verifiedBlockingDefects),
      String(row.unverifiedDegradedCount),
      String(row.reworkConverged),
      String(row.stalled),
      '',
    ].join(' | ').trim());
  }
  lines.push(
    '',
    '## 说明',
    '- 表中 `P/F/S` 分别代表实际通过（passed）、失败（failed）、跳过（skipped）；跳过项不计入通过。',
    '- 若模型回执缺少 token 用量，报告保持 `unknown` 并计入 `unknownUsageCalls`，不以 `0` 填充。',
    '- 本报告仅记录客观运行指标，不自动生成因果归因结论。',
    '',
  );
  return lines.join('\n');
}

function buildOfflineMockNodeTraces(drOn, revOn, e2eOn) {
  return {
    spec: { status: 'passed', durationMs: 10 },
    design_review: { status: drOn ? 'passed' : 'skipped', durationMs: drOn ? 12 : 0 },
    coding: { status: 'passed', durationMs: 25 },
    e2e_test: { status: e2eOn ? 'passed' : 'skipped', durationMs: e2eOn ? 20 : 0 },
    review: { status: revOn ? 'passed' : 'skipped', durationMs: revOn ? 15 : 0 },
  };
}

function buildOfflineMockAttempt(revOn, e2eOn) {
  return {
    attemptId: 'attempt-1',
    status: 'passed',
    routing: 'accepted',
    turns: 2,
    selfCheck: { ok: true, testsPassed: 3, testsFailed: 0, testsSkipped: 0, smokeOk: true },
    http: { passed: 4, failed: 0, skipped: 0 },
    browser: e2eOn
      ? { passed: 2, failed: 0, skipped: 0, status: 'passed' }
      : { passed: 0, failed: 0, skipped: 2, status: 'skipped' },
    review: revOn
      ? { verdict: 'pass', openBlockingIssues: 0, metrics: { verifiedBlockingDefects: 0, unverifiedDegradedCount: 0 }, issues: [] }
      : { verdict: 'skipped', openBlockingIssues: 0, metrics: null, issues: [] },
  };
}

function createOfflineMockRunner() {
  return async function mockRunDelivery(options) {
    const nodesById = new Map((options.workflowGraph?.nodes || []).map(n => [n.id, n]));
    const drOn = nodesById.get('design_review')?.enabled !== false;
    const revOn = nodesById.get('review')?.enabled !== false;
    const e2eOn = nodesById.get('e2e_test')?.enabled !== false && options.runBrowser !== false;
    const receipts = [
      { role: 'spec', purpose: 'design_spec', inputTokens: 100, outputTokens: 80, usageKnown: true, durationMs: 10 },
      { role: 'coding', purpose: 'coding_turn_1', inputTokens: null, outputTokens: null, usageKnown: false, durationMs: 25 },
      ...(drOn ? [{ role: 'review', purpose: 'design_review_gate', inputTokens: 80, outputTokens: 50, usageKnown: true, durationMs: 12 }] : []),
    ];
    return {
      runId: `dry-run-${options.projectId}-${options.ablationName}`,
      status: 'completed',
      phase: 'completed',
      durationMs: 120,
      receipts,
      usage: { calls: receipts.length, inputTokens: null, outputTokens: null, unknownUsageCalls: 1, totalDurationMs: 47, byRole: {} },
      nodeTraces: buildOfflineMockNodeTraces(drOn, revOn, e2eOn),
      attempts: [buildOfflineMockAttempt(revOn, e2eOn)],
      error: null,
    };
  };
}

function selectBenchmarks(allBenchmarks, caseIds) {
  if (!caseIds?.length || caseIds.includes('all')) return allBenchmarks;
  const byId = new Map(allBenchmarks.map(b => [b.id, b]));
  return caseIds.map(id => {
    const found = byId.get(id);
    if (!found) throw new Error(`Unknown benchmark case: ${id}`);
    return found;
  });
}

function selectPresets(ablationNames) {
  const names = ablationNames?.length ? ablationNames : DEFAULT_ABLATION_NAMES;
  return names.map(name => {
    const preset = Object.hasOwn(ABLATION_PRESETS, name) ? ABLATION_PRESETS[name] : null;
    if (!preset) throw new Error(`Unknown ablation preset: ${name}`);
    return preset;
  });
}

const LOCAL_RUNTIME_CHILD_SCRIPT = String.raw`
import http from 'node:http';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const workspace = process.env.TASKFLOW_LOCAL_WORKSPACE;
const dbPath = process.env.TASKFLOW_LOCAL_DB;
const appPath = path.join(workspace, 'src', 'app.mjs');
await mkdir(path.dirname(dbPath), { recursive: true });
const mod = await import(pathToFileURL(appPath).href);
const app = await mod.createApp({ databasePath: dbPath });
const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k.toLowerCase(), v]),
    );
    const out = await app.handle({ method: req.method, path: req.url, headers, body });
    res.writeHead(out?.status ?? 200, out?.headers || {});
    res.end(out?.body ?? '');
  } catch (err) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: err?.message || 'internal_error' }));
  }
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const { port } = server.address();
process.stdout.write(JSON.stringify({ ready: true, url: 'http://127.0.0.1:' + port }) + '\n');
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  try { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); } catch {}
  try { if (typeof app.close === 'function') await app.close(); } catch {}
  process.exit(0);
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { if (chunk.includes('STOP')) void shutdown(); });
process.stdin.resume();
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
`;

function killQuietly(child, signal) {
  try { child.kill(signal); } catch { /* process may have already exited */ }
}

function waitForLocalRuntimeReady(child) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      killQuietly(child, 'SIGKILL');
      reject(new Error(`Local runtime startup timed out. ${stderr.slice(0, 400)}`));
    }, 15_000);
    const cleanup = () => { clearTimeout(timer); };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { if (stderr.length < 4096) stderr += chunk; });
    child.stdout.on('data', chunk => {
      stdout += chunk;
      const nl = stdout.indexOf('\n');
      if (nl < 0) return;
      const line = stdout.slice(0, nl).trim();
      try {
        const msg = JSON.parse(line);
        if (msg?.ready && msg.url) { cleanup(); resolve(msg.url); }
      } catch {
        // Ignore non-JSON candidate log lines before readiness handshake.
      }
    });
    child.once('error', err => { cleanup(); reject(err); });
    child.once('exit', code => { cleanup(); reject(new Error(`Local runtime exited early (code ${code}): ${stderr.slice(0, 600)}`)); });
  });
}

function stopLocalRuntimeChild(child) {
  return new Promise(resolve => {
    if (child.exitCode !== null || child.killed) {
      resolve({ status: 'stopped', exitCode: child.exitCode ?? 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true });
      return;
    }
    const timer = setTimeout(() => {
      killQuietly(child, 'SIGKILL');
    }, 3000);
    child.once('exit', code => {
      clearTimeout(timer);
      resolve({ status: 'stopped', exitCode: code ?? 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true });
    });
    try { child.stdin.write('STOP\n'); child.stdin.end(); } catch { killQuietly(child); }
  });
}

export function createLocalProtocolRuntime() {
  return async ({ workspace }) => {
    const tmpDir = path.join(workspace, '.platform', 'tmp');
    await mkdir(tmpDir, { recursive: true });
    const dbPath = path.join(tmpDir, 'app.sqlite');
    const child = spawn(process.execPath, ['--input-type=module', '-e', LOCAL_RUNTIME_CHILD_SCRIPT], {
      cwd: workspace,
      env: { ...minimalEnv(), TASKFLOW_LOCAL_WORKSPACE: workspace, TASKFLOW_LOCAL_DB: dbPath },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const url = await waitForLocalRuntimeReady(child);
    return {
      url,
      pid: child.pid,
      stop: () => stopLocalRuntimeChild(child),
    };
  };
}

function releaseBatchEvidence(verification) {
  return {
    http: verification?.http?.batches ?? null,
    browser: verification?.browserSuite?.batches ?? null,
  };
}

function sliceVerdict(ev) {
  if (ev.phase !== 'slice_acceptance') return '';
  if (ev.skipped) return ' skipped=no_new_api';
  return ' ok=' + ev.ok + ' added=' + ev.added.length + ' regression=' + ev.regressed.length;
}

function outlineEvidence(outline) {
  return {
    outlineVersion: outline?.version ?? null,
    acceptanceScope: outline ? outline.acceptanceScope ?? 'full' : null,
  };
}

function planningEvidence({ taskPlan, spec, specHash, outlineHash, actualCodingMode = null, meeting }) {
  const outline = spec?.sliceOutline;
  return {
    planningPolicy: taskPlan?.planningPolicy ?? null, ...outlineEvidence(outline),
    meetingMode: meeting?.mode ?? (meeting ? 'discussion' : null), actualCodingMode,
    outlineHash: outlineHash ?? (outline ? specHash : null),
    assembledSpecHash: outlineHash ? specHash : null,
    tasks: (taskPlan?.tasks ?? []).map(({ id, sliceId, requirementIds }) => ({ id, sliceId, requirementIds })),
  };
}

function executionEvidence(result) {
  const { runId, status, phase, usage } = result;
  const calls = (result.receipts ?? []).map(receipt => {
    const { phase, taskId, role, purpose, model, finishReason, inputTokens, outputTokens, durationMs } = receipt;
    return { phase, taskId, role, purpose, model, finishReason, inputTokens, outputTokens, durationMs };
  });
  return {
    runId, status, phase, usage, calls,
    unreceiptedCalls: Math.max(0, (usage?.calls ?? calls.length) - calls.length),
    ...planningEvidence(result),
    releaseBatches: releaseBatchEvidence(result.releaseVerification),
  };
}

async function saveLiveRunArtifacts(targetOutDir, benchmark, preset, deliveryResult) {
  const artifactsDir = path.join(targetOutDir, 'runs', `${benchmark.id}-${preset.name}`);
  await mkdir(artifactsDir, { recursive: true });
  await writeFile(path.join(artifactsDir, 'run-evidence.json'), JSON.stringify(executionEvidence(deliveryResult), null, 2), 'utf8');
  if (deliveryResult.zipBytes) {
    await writeFile(path.join(artifactsDir, `${benchmark.id}-${preset.name}-delivery.zip`), deliveryResult.zipBytes);
  }
  const summary = deliveryResult.artifacts?.find(a => a.name === 'executive-summary.md');
  if (summary?.content) {
    await writeFile(path.join(artifactsDir, 'executive-summary.md'), summary.content, 'utf8');
  }
  const checks = (deliveryResult.artifacts ?? []).filter(a => /^independent-.*\.json$/u.test(a.name) && a.content);
  if (checks.length) {
    await writeFile(path.join(artifactsDir, 'slice-results.json'), JSON.stringify(checks.map(a => JSON.parse(a.content)), null, 2));
  }
  if (deliveryResult.nodeTraces) {
    await writeFile(path.join(artifactsDir, 'node-traces.json'), `${JSON.stringify(deliveryResult.nodeTraces, null, 2)}\n`, 'utf8');
  }
}

async function removeEvalWorkRoot(workRoot, runError) {
  if (!workRoot) return;
  try {
    await rm(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch (cleanupError) {
    if (!runError) throw cleanupError;
  }
}

async function executeSingleEvaluation({ benchmark, preset, mode, localRuntime, targetOutDir, executor, llmForRole, track, signal, stopOnFirstFailure }) {
  const workflowGraph = buildAblationWorkflowGraph(`eval-${benchmark.id}`, preset);
  const startedAt = Date.now();
  const useLocal = mode === 'live' && localRuntime;
  const projectProfile = track == null ? benchmark.scaleTier : undefined;
  let workRoot = null;
  let deliveryResult;
  let runError = null;
  try {
    workRoot = await mkdtemp(path.join(os.tmpdir(), 'tf-eval-'));
    deliveryResult = await executor({
      projectId: `eval-${benchmark.id}`,
      requirements: benchmark.requirements,
      workflowTemplate: 'standard',
      projectProfile,
      complexityTrack: track,
      workflowGraph,
      ablationName: preset.name,
      ablationConfig: preset,
      rootDir: workRoot,
      runBrowser: preset.e2eTest,
      stopOnFirstFailure,
      verifyArchive: mode === 'live',
      coldStartCheck: mode === 'live' && !useLocal && Boolean(process.env.EXECUTION_SANDBOX_EXE),
      ...(signal ? { signal } : {}),
      ...(useLocal ? { useSandbox: false, executable: null, startRuntime: createLocalProtocolRuntime() } : {}),
      ...(llmForRole ? { llmForRole } : {}),
      ...(mode === 'live' && { onProgress: ev => {
        if (!ev?.phase || ev.phase === 'trace_update') return;
        const task = ev.taskId ? ' task=' + ev.taskId : '';
        const verdict = sliceVerdict(ev);
        console.log(`[live ${benchmark.id}/${preset.name}] phase=${ev.phase}` + task + verdict);
      } }),
    });
  } catch (error) {
    runError = error;
    throw error;
  } finally {
    await removeEvalWorkRoot(workRoot, runError);
  }
  if (mode === 'live') await saveLiveRunArtifacts(targetOutDir, benchmark, preset, deliveryResult);
  const result = {
    ...deliveryResult,
    complexityAssessment: deliveryResult.complexityAssessment ?? assessTaskComplexity(benchmark.requirements, {
      requestedProfile: projectProfile, requestedTrack: track,
    }),
  };
  const metrics = extractRunMetrics({ result, benchmark, preset, mode, elapsedMs: Date.now() - startedAt });
  return { ...metrics, sandboxMode: useLocal ? 'local_runtime_unboxed' : 'sandbox_default' };
}

async function resolveEvalContext(rawOptions) {
  const opts = {
    mode: 'mock',
    confirmModelUsage: false,
    localRuntime: false,
    caseIds: ['all'],
    ablations: DEFAULT_ABLATION_NAMES,
    outDir: null,
    benchmarkDir: DEFAULT_BENCHMARK_DIR,
    runDelivery: null,
    ...rawOptions,
  };
  validateTrack(opts.track);
  if (opts.mode === 'live' && opts.confirmModelUsage !== true) {
    const err = new Error('Refused: --live mode invokes real external LLM APIs and requires explicit --confirm-model-usage authorization.');
    throw Object.assign(err, { code: 'model_usage_not_confirmed' });
  }
  if (opts.mode === 'live' && !opts.runDelivery) {
    await loadEnv();
  }
  const allBenchmarks = await loadBenchmarks(opts.benchmarkDir);
  const targetOutDir = opts.outDir
    ? path.resolve(opts.outDir)
    : await mkdtemp(path.join(os.tmpdir(), 'taskflow-eval-'));
  await mkdir(targetOutDir, { recursive: true });
  return {
    mode: opts.mode,
    track: opts.track,
    localRuntime: Boolean(opts.localRuntime),
    stopOnFirstFailure: opts.stopOnFirstFailure === true,
    selectedCases: selectBenchmarks(allBenchmarks, opts.caseIds),
    selectedPresets: selectPresets(opts.ablations),
    targetOutDir,
    signal: opts.signal ?? null,
    executor: opts.runDelivery ?? (opts.mode === 'live' ? runAgenticDelivery : createOfflineMockRunner()),
    llmForRole: opts.mode === 'live' && !opts.runDelivery ? () => createAgenticLlm({
      ...(opts.stopOnFirstFailure && { maxTransportRetries: 0 }),
      onReceipt: receipt => console.log('[model receipt] ' + JSON.stringify(receipt)),
    }) : null,
  };
}

export async function runEvaluationSuite(rawOptions = {}) {
  const ctx = await resolveEvalContext(rawOptions);
  const results = [];
  benchmarks: for (const benchmark of ctx.selectedCases) {
    for (const preset of ctx.selectedPresets) {
      ctx.signal?.throwIfAborted();
      const metrics = await executeSingleEvaluation({
        benchmark,
        preset,
        mode: ctx.mode,
        track: ctx.track,
        localRuntime: ctx.localRuntime,
        stopOnFirstFailure: ctx.stopOnFirstFailure,
        targetOutDir: ctx.targetOutDir,
        executor: ctx.executor,
        llmForRole: ctx.llmForRole,
        signal: ctx.signal,
      });
      ctx.signal?.throwIfAborted();
      results.push(metrics);
      if (ctx.stopOnFirstFailure && metrics.status === 'failed') break benchmarks;
    }
  }
  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    mode: ctx.mode,
    outDir: ctx.targetOutDir,
    results,
  };
  const jsonPath = path.join(ctx.targetOutDir, 'eval-report.json');
  const markdownPath = path.join(ctx.targetOutDir, 'eval-report.md');
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  await writeFile(markdownPath, renderEvaluationMarkdown(report), 'utf8');
  ctx.signal?.throwIfAborted();
  return { ...report, jsonPath, markdownPath };
}

function consumeOptionValue(argv, index, flag) {
  const val = argv[index + 1];
  if (!val || val.startsWith('--')) throw new Error(`Option ${flag} requires a value.`);
  return val;
}

function validateTrack(track) {
  if (track !== undefined && !normalizeComplexityTrack(track)) {
    throw new Error('--track must be auto, simple, or complex.');
  }
  return track;
}

export function parseCliArgs(argv) {
  const opts = {
    list: false,
    mode: 'mock',
    confirmModelUsage: false,
    localRuntime: false,
    caseIds: ['all'],
    ablations: [...DEFAULT_ABLATION_NAMES],
    outDir: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') opts.list = true;
    else if (arg === '--dry-run') opts.mode = 'mock';
    else if (arg === '--live') opts.mode = 'live';
    else if (arg === '--confirm-model-usage') opts.confirmModelUsage = true;
    else if (arg === '--local-runtime') opts.localRuntime = true;
    else if (arg === '--stop-on-first-failure') opts.stopOnFirstFailure = true;
    else if (arg === '--case') { opts.caseIds = consumeOptionValue(argv, i, arg).split(',').filter(Boolean); i += 1; }
    else if (arg === '--ablation' || arg === '--ablations') {
      opts.ablations = consumeOptionValue(argv, i, arg).split(',').filter(Boolean);
      i += 1;
    } else if (arg === '--out') { opts.outDir = consumeOptionValue(argv, i, arg); i += 1; }
    else if (arg === '--track') { opts.track = validateTrack(consumeOptionValue(argv, i, arg)); i += 1; }
  }
  return opts;
}

function formatBenchmarkList(benchmarks) {
  const lines = ['Available evaluation benchmarks:', ''];
  for (const item of benchmarks) {
    const firstReq = item.requirementIds[0] || 'none';
    const lastReq = item.requirementIds.at(-1) || 'none';
    lines.push(
      `- ${item.id} (${item.title}) | scale: ${item.scaleTier} (${item.expectedFileRange} files) | requirements: ${item.requirementIds.length} (${firstReq}..${lastReq}) | change scenario: ${item.changeScenario}`,
    );
  }
  return lines.join('\n');
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.list) {
    const benchmarks = await loadBenchmarks();
    console.log(formatBenchmarkList(benchmarks));
    return 0;
  }
  if (opts.mode === 'live' && !opts.confirmModelUsage) {
    console.error('拒绝执行：--live 模式将触发真实外部大模型 API 调用，必须显式传入 --confirm-model-usage 授权确认。未发起任何外部请求。');
    return 2;
  }
  const controller = new AbortController();
  const onSignal = () => controller.abort(Object.assign(new Error('Evaluation interrupted by signal.'), { code: 'evaluation_aborted' }));
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    const report = await runEvaluationSuite({ ...opts, signal: controller.signal });
    controller.signal.throwIfAborted();
    console.log(`Evaluation complete (${report.mode}): ${report.results.length} runs.`);
    console.log(`JSON report: ${report.jsonPath}`);
    console.log(`Markdown report: ${report.markdownPath}`);
    return opts.stopOnFirstFailure && report.results.some(run => run.status === 'failed') ? 1 : 0;
  } catch (error) {
    if (controller.signal.aborted || error?.code === 'evaluation_aborted') {
      console.error(error?.message || 'Evaluation interrupted by signal.');
      return 130;
    }
    throw error;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().then(code => {
    process.exitCode = code;
  }).catch(error => {
    console.error(error?.message || String(error));
    process.exitCode = 1;
  });
}
