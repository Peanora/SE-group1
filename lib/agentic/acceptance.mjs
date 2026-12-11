import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles } from '../runtime/project-files.mjs';
import { installWebShell, validateWebDeliverySources, verifyWebShell } from '../runtime/web-delivery.mjs';
import { startWebRuntime } from '../runtime/web-runtime.mjs';
import { computeSourceHash } from './coder.mjs';
import { REVIEW_SEATS } from './prompts/review.mjs';
import { buildHandoffContract } from './context.mjs';
import { extractJsonObject, summarizeReceipts } from './llm.mjs';
import {
  buildAcceptanceTestSystemPrompt,
  buildAcceptanceTestUserPrompt,
  buildSingleScriptUserPrompt,
} from './prompts/acceptance.mjs';
import {
  ACCEPTANCE_POLICY_HASH,
  ACCEPTANCE_POLICY_VERSION,
  assertNoScriptRelaxation,
  extendCoverageBaseline,
  suiteCoverageBaseline,
  validateAcceptanceScript,
} from './acceptance/validation.mjs';
import { httpGenerationBatches, mergeHttpTestChunks, needsChunkedGeneration } from './acceptance/generation-context.mjs';
import { acceptanceSuiteJunit } from './acceptance/junit.mjs';
import { launchEdgeBrowser, runAcceptanceSuiteOnWorkspace } from './acceptance/runner.mjs';
import {
  buildEvidenceIndexMarkdown,
  buildReviewReportMarkdown,
  markBugTrackerResolvedForRework,
  reviewCandidateAndTests,
  updateBugTracker,
} from './acceptance/review.mjs';

export {
  ACCEPTANCE_POLICY_HASH,
  ACCEPTANCE_POLICY_VERSION,
  assertNoScriptRelaxation,
  buildEvidenceIndexMarkdown,
  buildReviewReportMarkdown,
  markBugTrackerResolvedForRework,
  reviewCandidateAndTests,
  runAcceptanceSuiteOnWorkspace,
  updateBugTracker,
  validateAcceptanceScript,
};

function formatTestRawLog(label, suite) {
  if (!suite) return '';
  if (suite.skipped) return `=== ${label} (SKIPPED) ===`;
  const lines = [`=== ${label} (${suite.ok ? 'PASSED' : 'FAILED'}: ${suite.passed ?? 0} passed / ${suite.failed ?? 0} failed) ===`];
  for (const c of suite.cases || []) {
    lines.push(`${c.passed ? '[PASS]' : '[FAIL]'} ${c.name} (${c.durationMs ?? 0}ms)`);
  }
  for (const f of suite.failures || []) {
    lines.push(`\n--- FAILURE: ${f.name} ---\n${f.message}\n${f.stack || ''}`.trimEnd());
  }
  if (suite.stderr?.trim()) {
    lines.push(`\n--- STDERR ---\n${suite.stderr.trim()}`);
  }
  return lines.join('\n');
}

function createVerificationChat(llm, signal, tracer, receipts, nodeId) {
  return async opts => {
    signal?.throwIfAborted();
    const res = await llm.chat({ ...opts, signal, role: 'verification' });
    if (res.receipt) receipts.push(res.receipt);
    tracer?.recordPrompt(nodeId, {
      role: 'verification',
      purpose: opts.purpose || 'generate_tests',
      model: res.receipt?.model,
      messages: opts.messages,
      responsePreview: res.content,
      durationMs: res.receipt?.durationMs,
      inputTokens: res.receipt?.inputTokens,
      outputTokens: res.receipt?.outputTokens,
    });
    return res;
  };
}

class AcceptanceGenerationError extends Error {}

function parseAcceptanceResponse(response) {
  if (response.finishReason === 'length') throw new AcceptanceGenerationError('Truncated acceptance script response.');
  try {
    return extractJsonObject(response.content);
  } catch (error) {
    throw new AcceptanceGenerationError(error.message);
  }
}

function suiteCodeKey(kind) {
  return kind === 'http' ? 'httpTestCode' : 'browserTestCode';
}

function readSuiteDraft(parsed, kind) {
  const code = parsed[suiteCodeKey(kind)];
  return {
    code: typeof code === 'string' ? code : '',
    coverageSummary: typeof parsed.coverageSummary === 'string' ? parsed.coverageSummary : '',
  };
}

async function generateSingleAcceptanceScript(chat, systemPrompt, options, kind, repair) {
  const baseUserPrompt = buildAcceptanceTestUserPrompt({
    ...options, layer: kind === 'http' ? 'api' : 'e2e', ...repair,
  });
  const res = await chat({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: buildSingleScriptUserPrompt(baseUserPrompt, kind) },
    ],
    jsonMode: true,
    maxOutputTokens: 12288,
    purpose: `generate_${kind}_script`,
  });
  return readSuiteDraft(parseAcceptanceResponse(res), kind);
}

function checkGeneratedSuite(code, kind, options) {
  const layer = kind === 'http' ? 'api' : 'e2e';
  const cases = options.testCases.filter(item => item.layer === layer);
  const check = validateAcceptanceScript(code, kind, {
    requiredTestCaseIds: cases.map(item => item.id),
    requireReqTags: true,
    requiredReqIds: cases.flatMap(item => item.reqIds).filter(id => id.startsWith('REQ-')),
    forbidExports: options.chunk === true,
  });
  if (check.syntaxError && options.allowSyntaxRepair) return [];
  if (!check.ok) return check.errors;
  // Individual HTTP batches cover a subset; the merged script owns the full baseline.
  if (options.chunk) return [];
  const baseline = suiteCoverageBaseline(options.coverageBaseline, kind);
  const previous = options.previousScripts?.[suiteCodeKey(kind)];
  if (previous || baseline) {
    try {
      assertNoScriptRelaxation(previous, code, kind, baseline);
    } catch (error) {
      return [error.message];
    }
  }
  return [];
}

export function hashAcceptanceScripts(httpTestCode, browserTestCode) {
  return {
    httpTestCode,
    browserTestCode,
    httpHash: createHash('sha256').update(httpTestCode).digest('hex'),
    browserHash: createHash('sha256').update(browserTestCode).digest('hex'),
  };
}

export function acceptanceScriptsForExecution(scripts) {
  return {
    httpTestCode: scripts.syntaxDrafts?.httpTestCode ?? scripts.httpTestCode,
    browserTestCode: scripts.syntaxDrafts?.browserTestCode ?? scripts.browserTestCode,
  };
}

function scopeTestPrompt(prompt, { runApiTest, runE2eTest }) {
  if (runApiTest && runE2eTest) return prompt;
  const disabledField = runApiTest ? 'browserTestCode' : 'httpTestCode';
  return `${prompt}\nThe workflow has disabled ${disabledField}. Return an empty string for that field and cover requirements with the enabled suite.`;
}

function failedGeneration(errors) {
  return new AcceptanceGenerationError('Independent Test Agent failed to produce valid test scripts: ' + errors.join('; '));
}

function reportFailedDraft(options, kind, attempt, failedDraft, staticValidationErrors) {
  options.tracer?.log(options.nodeId, 'warn', 'static_guard',
    `${kind} acceptance script validation (${attempt}/3): ${staticValidationErrors.join('; ')}`);
  return { failedDraft, staticValidationErrors };
}

async function repairAcceptanceUnit(chat, systemPrompt, options, kind, initialDraft = null, initialRepair = {}) {
  let repair = initialRepair;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    options.signal?.throwIfAborted();
    let part;
    let errors;
    try {
      part = attempt === 1 && initialDraft
        ? initialDraft
        : await generateSingleAcceptanceScript(chat, systemPrompt, options, kind, repair);
      errors = checkGeneratedSuite(part.code, kind, options);
    } catch (error) {
      if (!(error instanceof AcceptanceGenerationError)) throw error;
      errors = [...(repair.staticValidationErrors ?? []), error.message];
    }
    options.signal?.throwIfAborted();
    if (!errors.length) return { ...part, attempts: attempt };
    repair = reportFailedDraft(options, kind, attempt, part?.code ?? repair.failedDraft, errors);
  }
  throw failedGeneration(repair.staticValidationErrors);
}

function collectGeneratedScripts(httpTestCode, browserTestCode, parts) {
  return {
    httpTestCode,
    browserTestCode,
    coverageSummary: parts.map(part => part.coverageSummary).filter(Boolean).join(' | '),
  };
}

async function generateChunkedScripts(chat, systemPrompt, input) {
  const options = { ...input, allowSyntaxRepair: false };
  const { runApiTest, runE2eTest } = options.testSwitches;
  const httpParts = [];
  if (runApiTest) {
    for (const batch of httpGenerationBatches(options)) {
      httpParts.push(await repairAcceptanceUnit(chat, systemPrompt, batch, 'http'));
    }
  }
  const httpTestCode = mergeHttpTestChunks(httpParts.map(part => part.code));
  if (runApiTest) {
    const errors = checkGeneratedSuite(httpTestCode, 'http', options);
    if (errors.length) throw failedGeneration(errors);
  }
  const browserPart = runE2eTest
    ? await repairAcceptanceUnit(chat, systemPrompt, options, 'browser')
    : {};
  return collectGeneratedScripts(httpTestCode, browserPart.code ?? '', [...httpParts, browserPart]);
}

async function generateCombinedScripts(chat, systemPrompt, options) {
  const prompt = scopeTestPrompt(buildAcceptanceTestUserPrompt(options), options.testSwitches);
  const response = await chat({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: prompt },
    ],
    jsonMode: true,
    maxOutputTokens: 12288,
    purpose: options.previousScripts ? 'revise_tests_1' : 'generate_tests_1',
  });
  let parsed;
  let repair;
  try {
    parsed = parseAcceptanceResponse(response);
  } catch (error) {
    if (!(error instanceof AcceptanceGenerationError)) throw error;
    repair = { staticValidationErrors: [error.message] };
  }
  const { runApiTest, runE2eTest } = options.testSwitches;
  const generate = kind => repairAcceptanceUnit(chat, systemPrompt, options, kind, parsed && readSuiteDraft(parsed, kind), repair);
  const http = runApiTest ? await generate('http') : { code: '' };
  const browser = runE2eTest ? await generate('browser') : { code: '' };
  const parts = parsed && (http.attempts ?? 1) === 1 && (browser.attempts ?? 1) === 1
    ? [readSuiteDraft(parsed, 'http')]
    : [http, browser].filter(part => !parsed || part.attempts > 1);
  return collectGeneratedScripts(http.code, browser.code, parts);
}

function acceptanceGenerationOptions({
  llm,
  requirements,
  spec = null,
  testPlan = null,
  testCases = testPlan?.testCases ?? [],
  candidateFiles,
  previousScripts = null,
  coverageBaseline = null,
  feedback = null,
  failedDraft,
  staticValidationErrors,
  allowSyntaxRepair = false,
  tracer = null,
  signal,
  testSwitches = { runApiTest: true, runE2eTest: true },
  browserCoverageEnabled,
} = {}) {
  return { llm, requirements, spec, testPlan, testCases, candidateFiles, previousScripts, coverageBaseline,
    feedback, failedDraft, staticValidationErrors, tracer, signal, testSwitches, allowSyntaxRepair, browserCoverageEnabled };
}

function collectGeneratedEvidence(parsed, allowSyntaxRepair) {
  const { coverageSummary, ...code } = parsed;
  const syntaxDrafts = {};
  if (allowSyntaxRepair) {
    for (const kind of ['http', 'browser']) {
      const key = suiteCodeKey(kind);
      if (!validateAcceptanceScript(code[key], kind).syntaxError) continue;
      syntaxDrafts[key] = code[key];
      code[key] = '';
    }
  }
  const scripts = hashAcceptanceScripts(code.httpTestCode, code.browserTestCode);
  if (Object.keys(syntaxDrafts).length) return { ...scripts, coverageSummary: '', syntaxDrafts };
  return { ...scripts, coverageSummary };
}

export async function generateAcceptanceScripts(config = {}) {
  const input = acceptanceGenerationOptions(config);
  const { llm, signal, tracer, testSwitches } = input;
  const receipts = [];
  const nodeId = testSwitches.runApiTest ? 'api_test' : 'e2e_test';
  const chat = createVerificationChat(llm, signal, tracer, receipts, nodeId);
  const systemPrompt = buildAcceptanceTestSystemPrompt();
  const options = { ...input, nodeId };
  const generate = needsChunkedGeneration(input) ? generateChunkedScripts : generateCombinedScripts;
  const parsed = await generate(chat, systemPrompt, options);
  signal?.throwIfAborted();
  return { ...collectGeneratedEvidence(parsed, input.allowSyntaxRepair), receipts, usage: summarizeReceipts(receipts) };
}

function resolveAcceptanceOptions(options = {}) {
  const defaults = {
    spec: null,
    testPlan: null,
    staticAudit: null,
    bugTracker: [],
    executable: process.env.EXECUTION_SANDBOX_EXE,
    startRuntime: startWebRuntime,
    launchBrowser: launchEdgeBrowser,
    runBrowser: true,
    runApiTest: true,
    runE2eTest: true,
    runReview: true,
    parallelReviewSeats: true,
    maxTestRounds: 2,
    previousScripts: null,
    attempt: 1,
    tracer: null,
    onProgress: () => {},
    reviewDataDir: null,
    reviewIdentity: null,
    reworkMs: null,
    reworkEvidence: {},
  };
  const resolved = { ...options };
  for (const [key, fallback] of Object.entries(defaults)) {
    if (resolved[key] === undefined) resolved[key] = fallback;
  }
  resolved.runE2eTest = resolved.runE2eTest && resolved.runBrowser;
  return resolved;
}

function summarizeScripts(scripts) {
  if (!scripts) return null;
  return {
    httpTestCode: scripts.httpTestCode,
    browserTestCode: scripts.browserTestCode,
    httpHash: scripts.httpHash,
    browserHash: scripts.browserHash,
    coverageSummary: scripts.coverageSummary,
  };
}

export function buildAcceptanceOutcome({
  status,
  routing,
  candidateCommit,
  sourceHash,
  scripts,
  execution,
  review,
  evidenceIndex = null,
  rounds,
  stalled = false,
  receipts,
  extra = {},
}) {
  return {
    status,
    routing,
    ...extra,
    candidateCommit,
    sourceHash,
    scripts: summarizeScripts(scripts),
    execution,
    review,
    reportMarkdown: review?.reportMarkdown ?? null,
    evidenceIndex,
    rounds,
    stalled,
    receipts,
    usage: summarizeReceipts(receipts),
  };
}

function registerArtifactVersions(tracer, names, artifact) {
  for (const name of names) tracer?.registerArtifact({ ...artifact, name });
}

export function recordSuiteArtifacts({ tracer, attempt, round, nodeId, suite }) {
  const isApi = nodeId === 'api_test';
  const label = isApi ? '自动化接口测试（HTTP + SQLite 重启持久化）' : '端到端集成验收（桌面 1280×800 + 窄屏 390×844 Edge）';
  const prefix = isApi ? 'http' : 'e2e';
  const junitKind = isApi ? 'api' : 'e2e';
  const stamp = 'a' + attempt + '-r' + round;
  const rawLog = formatTestRawLog(label, suite);
  registerArtifactVersions(tracer, [prefix + '-test-log-' + stamp + '.txt', prefix + '-test-log-r' + attempt + '.txt'], {
    nodeId, title: label + '原始日志', stageId: 'export', kind: 'log', content: rawLog,
  });

  const xml = acceptanceSuiteJunit(junitKind, suite);
  if (xml) {
    registerArtifactVersions(tracer, ['junit-' + junitKind + '-' + stamp + '.xml', 'junit-' + junitKind + '.xml'], {
      nodeId, title: label + ' JUnit', stageId: 'export', kind: 'xml', content: xml,
    });
  }
  for (const [index, screenshot] of (suite.screenshots ?? []).entries()) {
    tracer?.registerArtifact({
      nodeId, name: 'e2e-failure-' + stamp + '-' + (index + 1) + '.png',
      title: screenshot.testName + ' (' + screenshot.viewport + ')',
      stageId: 'export', kind: 'image', content: screenshot.bytesBase64,
    });
  }
  return rawLog;
}

function suiteScriptArtifact(suite, code, name) {
  return !suite.skipped && code ? name : null;
}

export function recordHttpComplete({
  tracer,
  attempt,
  round = 1,
  httpScriptName,
  browserScriptName,
  scripts,
  httpResult,
  runE2eTest,
  nodeMetrics = null,
}) {
  const rawLog = recordSuiteArtifacts({ tracer, attempt, round, nodeId: 'api_test', suite: httpResult });
  tracer?.finishNode('api_test', {
    status: httpResult.skipped ? 'skipped' : (httpResult.ok ? 'passed' : 'failed'),
    nodeMetrics,
    attempt,
    summary: httpResult.skipped
      ? '自动化接口测试已按工作流配置跳过（未验证）。'
      : `自动化接口测试${httpResult.ok ? '全部通过' : '发现失败'}：${httpResult.passed} 通过 / ${httpResult.failed} 失败。`,
    testSuite: {
      kind: 'api_http_sqlite',
      scriptArtifact: suiteScriptArtifact(httpResult, scripts.httpTestCode, httpScriptName),
      logArtifact: `http-test-log-r${attempt}.txt`,
      passed: httpResult.passed,
      failed: httpResult.failed,
      cases: httpResult.cases || [],
      failures: httpResult.failures || [],
      rawLog,
    },
    handoffToNext: !httpResult.skipped && runE2eTest ? buildHandoffContract({
      fromNode: 'api_test',
      toNode: 'e2e_test',
      summary: `自动化接口测试完成（${httpResult.passed} 通过 / ${httpResult.failed} 失败），交接至端到端集成验收（真实 Edge 双视口）。`,
      artifactHashes: { [httpScriptName]: scripts.httpHash },
      keyDecisions: (httpResult.cases || []).slice(0, 10).map(c => `${c.passed ? 'PASS' : 'FAIL'} ${c.name}`),
      nextPromptPreview: `独立副本重新初始化 SQLite 数据库并执行 ${browserScriptName}（桌面 1280×800 + 窄屏 390×844 Microsoft Edge）。`,
    }) : null,
  });
}

export function recordBrowserComplete({
  tracer,
  attempt,
  round = 1,
  candidateCommit,
  httpScriptName,
  browserScriptName,
  scripts,
  browserResult,
  reviewEnabled,
  seatsCount,
  nodeMetrics = null,
}) {
  const rawLog = recordSuiteArtifacts({ tracer, attempt, round, nodeId: 'e2e_test', suite: browserResult });
  tracer?.finishNode('e2e_test', {
    status: browserResult.skipped ? 'skipped' : (browserResult.ok ? 'passed' : 'failed'),
    nodeMetrics,
    attempt,
    summary: browserResult.skipped
      ? '端到端浏览器测试已按配置跳过。'
      : `端到端集成验收${browserResult.ok ? '全部通过' : '发现失败'}：${browserResult.passed} 通过 / ${browserResult.failed} 失败。`,
    testSuite: {
      kind: 'e2e_browser_edge',
      scriptArtifact: suiteScriptArtifact(browserResult, scripts.browserTestCode, browserScriptName),
      logArtifact: `e2e-test-log-r${attempt}.txt`,
      passed: browserResult.passed,
      failed: browserResult.failed,
      cases: browserResult.cases || [],
      failures: browserResult.failures || [],
      rawLog,
    },
    handoffToNext: reviewEnabled ? buildHandoffContract({
      fromNode: 'e2e_test',
      toNode: 'review',
      summary: `将冻结源码与已启用的测试证据交给 ${seatsCount} 席独立代码审查 Agent。`,
      artifactHashes: {
        ...(scripts.httpTestCode ? { [httpScriptName]: scripts.httpHash } : {}),
        ...(scripts.browserTestCode ? { [browserScriptName]: scripts.browserHash } : {}),
      },
      keyDecisions: [
        `候选提交：${candidateCommit}`,
        `E2E 结果：${browserResult.skipped ? '已跳过' : summarizeSuite(browserResult)}`,
      ],
      nextPromptPreview: `向 ${seatsCount} 席独立审查 Agent 发送原始需求、冻结源码、测试脚本与实际执行结果。`,
    }) : null,
  });
}

function describeReviewNextStep(lastReview) {
  if (lastReview.complete === false || ['stalled', 'verification_failed'].includes(lastReview.routing)) return null;
  if (lastReview.routing === 'accepted') {
    return {
      target: 'release',
      preview: '全部阻塞项清零，放行至 ZIP 封存与干净目录冷启动复验。',
    };
  }
  if (lastReview.routing === 'reverify_same_candidate') {
    return {
      target: 'api_test',
      preview: `测试缺口反馈（零编码同提交复验）：${lastReview.blockingVerificationGaps.map(i => `[${i.key}] ${i.title}`).join('；')}`,
    };
  }
  return {
    target: 'coding',
    preview: `代码缺陷返工清单（发回 Coding Agent）：${lastReview.blockingCodeDefects.map(i => `[${i.key}] ${i.title} (${i.target})`).join('；')}`,
  };
}

export function recordReviewComplete({ tracer, attempt, round = 1, lastReview, nodeMetrics = null }) {
  const reportName = `review-report-r${attempt}.md`;
  registerArtifactVersions(tracer, ['review-report-a' + attempt + '-r' + round + '.md', reportName], {
    nodeId: 'review',
    title: `独立代码审查报告（第 ${attempt} 轮）`,
    stageId: 'review',
    kind: 'markdown',
    content: lastReview.reportMarkdown,
  });
  const nextStep = describeReviewNextStep(lastReview);
  tracer?.finishNode('review', {
    status: lastReview.routing === 'accepted' ? 'passed' : 'failed',
    nodeMetrics,
    attempt,
    summary: `审查裁决：${lastReview.verdict} → ${lastReview.routing}（阻塞 ${lastReview.openBlockingIssues} 项，建议 ${lastReview.advisories.length} 项），已提交 ${reportName}。`,
    reviewSeats: {
      mode: lastReview.reviewMode,
      reportArtifact: reportName,
      verdict: lastReview.verdict,
      routing: lastReview.routing,
      openBlockingIssues: lastReview.openBlockingIssues,
      metrics: lastReview.metrics ?? null,
      bugTracker: lastReview.bugTracker ?? [],
      seats: lastReview.seats,
    },
    handoffToNext: nextStep && buildHandoffContract({
      fromNode: 'review',
      toNode: nextStep.target,
      summary: nextStep.preview,
      artifactHashes: { [reportName]: createHash('sha256').update(lastReview.reportMarkdown).digest('hex') },
      keyDecisions: (lastReview.seats || []).map(s => `${s.title}: ${s.verdict}（${s.blockingCount} 阻塞）`),
      payload: { verdict: lastReview.verdict, routing: lastReview.routing, blockingIssues: lastReview.blockingCodeDefects, verificationGaps: lastReview.blockingVerificationGaps },
      nextPromptPreview: nextStep.preview,
    }),
  });
}

function canReuseScripts(scripts, { runApiTest, runE2eTest }) {
  return scripts && (!runApiTest || scripts.httpTestCode) && (!runE2eTest || scripts.browserTestCode);
}

function acceptedPreviousScripts(scripts) {
  if (!scripts) return null;
  const entries = ['http', 'browser'].flatMap(kind => {
    const key = suiteCodeKey(kind);
    return validateAcceptanceScript(scripts[key], kind).ok ? [[key, scripts[key]]] : [];
  });
  return entries.length ? Object.fromEntries(entries) : null;
}

export async function ensureRoundScripts({ opts, validatedFiles, scripts, testFeedback, round, allReceipts }) {
  const { runApiTest, runE2eTest } = opts;
  if (!runApiTest && !runE2eTest) return hashAcceptanceScripts('', '');
  if (!testFeedback && canReuseScripts(scripts, opts)) {
    return {
      ...scripts,
      ...hashAcceptanceScripts(runApiTest ? scripts.httpTestCode : '', runE2eTest ? scripts.browserTestCode : ''),
    };
  }
  const nodeId = runApiTest ? 'api_test' : 'e2e_test';
  opts.onProgress({ phase: 'generate_tests', round });
  opts.tracer?.log(
    nodeId,
    'info',
    'generate_scripts',
    testFeedback
      ? '根据审查反馈修补独立测试脚本（反放宽门禁生效）…'
      : '独立测试 Agent 正在基于原始需求为已启用的验收套件生成测试脚本…',
  );
  const generated = await generateAcceptanceScripts({
    llm: opts.llm,
    requirements: opts.requirements,
    spec: opts.spec,
    testPlan: opts.testPlan,
    testCases: opts.testCases,
    coverageBaseline: opts.coverageBaseline,
    allowSyntaxRepair: opts.allowSyntaxRepair,
    candidateFiles: validatedFiles,
    previousScripts: acceptedPreviousScripts(scripts),
    feedback: testFeedback,
    failedDraft: opts.failedDraft,
    staticValidationErrors: opts.staticValidationErrors,
    tracer: opts.tracer,
    signal: opts.signal,
    testSwitches: { runApiTest, runE2eTest },
    browserCoverageEnabled: opts.browserCoverageEnabled,
  });
  allReceipts.push(...generated.receipts);
  if (generated.syntaxDrafts) {
    opts.tracer?.log(nodeId, 'warn', 'scripts_syntax_pending', 'Test script syntax requires verification-stage repair.');
    return generated;
  }
  opts.tracer?.log(
    nodeId,
    'success',
    'scripts_ready',
    `测试样例已生成并通过静态安全校验（覆盖说明：${generated.coverageSummary || '未提供覆盖说明'}）。`,
  );
  return generated;
}

export function registerScript(tracer, nodeId, name, title, content) {
  tracer?.registerArtifact({ nodeId, name, title, stageId: 'export', kind: 'code', content });
}

function summarizeSuite(suite) {
  return suite.skipped ? 'skipped (not verified)' : `${suite.passed} passed / ${suite.failed} failed`;
}

export function buildSkippedReview(routing, summary) {
  return {
    complete: true,
    skipped: true,
    reviewMode: 'skipped',
    verdict: 'skipped',
    routing,
    openBlockingIssues: 0,
    blockingCodeDefects: [],
    blockingVerificationGaps: [],
    advisories: [],
    seats: [],
    metrics: null,
    summary,
  };
}

function skipIndependentReview(tracer, execution) {
  const summary = '工作流配置已禁用独立代码审查（已跳过，0 次模型调用，未验证）。';
  tracer?.finishNode('review', { status: 'skipped', summary });
  return buildSkippedReview(execution.allPassed ? 'accepted' : 'rework_code', summary);
}

export async function executeIndependentReview({
  opts, canonicalRoot, validatedFiles, sourceHash, activeScripts, execution, rounds, round, seatsCount,
}) {
  const { attempt, candidateCommit, tracer, parallelReviewSeats } = opts;
  opts.onProgress({ phase: 'independent_review', round, allPassed: execution.allPassed });
  tracer?.startNode('review', {
    attempt,
    summary: parallelReviewSeats
      ? `第 ${attempt} 轮候选：并发启动 ${seatsCount} 席独立审查 Agent 审计提交 ${String(candidateCommit || '').slice(0, 8)} 并生成正式审查报告。`
      : `第 ${attempt} 轮候选：启动独立审查 Agent。`,
    inputContext: {
      fromNode: 'e2e_test',
      candidateCommit,
      sourceHash,
      httpSummary: summarizeSuite(execution.http),
      e2eSummary: summarizeSuite(execution.browserSuite),
      reviewMode: parallelReviewSeats ? 'multi_agent_parallel' : 'single_agent',
    },
  });

  const review = await reviewCandidateAndTests({
    llm: opts.llm,
    requirements: opts.requirements,
    candidateFiles: validatedFiles,
    httpTestCode: activeScripts.httpTestCode,
    browserTestCode: activeScripts.browserTestCode,
    executionResult: execution,
    staticAudit: opts.staticAudit,
    bugTracker: opts.bugTracker,
    previousIssues: rounds.at(-1)?.review?.issues ?? [],
    parallelSeats: parallelReviewSeats,
    attempt,
    round,
    candidateCommit,
    sourceHash,
    tracer,
    signal: opts.signal,
    reviewDataDir: opts.reviewDataDir ?? canonicalRoot,
    reviewIdentity: opts.reviewIdentity ?? {
      runId: canonicalRoot,
      reviewId: `${canonicalRoot}/${candidateCommit}/${attempt}/${round}`,
    },
    reworkMs: opts.reworkMs,
    reworkEvidence: opts.reworkEvidence,
  });
  return review;
}

async function executeAcceptanceRound({
  opts,
  workspace,
  canonicalRoot,
  validatedFiles,
  sourceHash,
  scripts,
  testFeedback,
  rounds,
  allReceipts,
  round,
}) {
  const { attempt, candidateCommit, tracer, runApiTest, runE2eTest, runReview } = opts;
  const httpScriptName = `http-tests-r${attempt}.test.mjs`;
  const browserScriptName = `e2e-tests-r${attempt}.test.mjs`;
  if (runApiTest) {
    tracer?.startNode('api_test', {
      attempt,
      summary: `第 ${attempt} 轮候选：准备并执行独立 HTTP/SQLite 自动化接口测试。`,
      inputContext: {
        fromNode: 'coding', candidateCommit, sourceHash,
        fileList: validatedFiles.map(f => f.path),
        reusingPreviousScripts: Boolean(scripts && !testFeedback),
      },
    });
  }
  if (runE2eTest) {
    tracer?.startNode('e2e_test', {
      attempt,
      summary: `第 ${attempt} 轮候选：准备真实 Microsoft Edge 桌面与窄屏端到端集成验收。`,
      inputContext: { fromNode: runApiTest ? 'api_test' : 'coding', candidateCommit, sourceHash, scriptArtifact: browserScriptName },
    });
  }

  const activeScripts = await ensureRoundScripts({ opts, validatedFiles, scripts, testFeedback, round, allReceipts });
  if (activeScripts.httpTestCode) registerScript(tracer, 'api_test', httpScriptName, '自动化接口测试样例', activeScripts.httpTestCode);
  if (activeScripts.browserTestCode) registerScript(tracer, 'e2e_test', browserScriptName, '端到端集成测试样例', activeScripts.browserTestCode);

  opts.onProgress({ phase: 'execute_tests', round });
  const seatsCount = opts.parallelReviewSeats ? REVIEW_SEATS.length : 1;
  const execution = await runAcceptanceSuiteOnWorkspace({
    workspace,
    ...acceptanceScriptsForExecution(activeScripts),
    executable: opts.executable,
    startRuntime: opts.startRuntime,
    launchBrowser: opts.launchBrowser,
    runBrowser: runE2eTest,
    runApiTest,
    signal: opts.signal,
    onHttpComplete: httpResult => recordHttpComplete({
      tracer, attempt, round, runE2eTest, httpScriptName, browserScriptName, scripts: activeScripts, httpResult,
    }),
    onBrowserComplete: browserResult => recordBrowserComplete({
      tracer, attempt, round, candidateCommit, httpScriptName, browserScriptName, scripts: activeScripts, browserResult,
      reviewEnabled: runReview, seatsCount,
    }),
  });

  if (execution.scriptSyntaxError) {
    const summary = '独立测试脚本语法检查失败，本轮跳过审查。';
    tracer?.finishNode('review', { attempt, status: 'skipped', summary });
    return { scripts: activeScripts, execution, review: buildSkippedReview('reverify_same_candidate', summary) };
  }
  const review = runReview
    ? await executeIndependentReview({ opts, canonicalRoot, validatedFiles, sourceHash, activeScripts, execution, rounds, round, seatsCount })
    : skipIndependentReview(tracer, execution);
  if (runReview) recordReviewComplete({ tracer, attempt, round, lastReview: review });
  allReceipts.push(...(review.receipts ?? []));
  return { scripts: activeScripts, execution, review };
}

function resolveRoundDecision({ opts, sourceHash, scripts, execution, review, rounds, allReceipts }) {
  if (execution.scriptSyntaxError) return null;
  const base = {
    candidateCommit: opts.candidateCommit,
    sourceHash,
    scripts,
    execution,
    review,
    rounds,
    receipts: allReceipts,
  };
  if (!review.complete) {
    return buildAcceptanceOutcome({
      ...base,
      status: 'failed',
      routing: 'stalled',
      stalled: true,
      extra: {
        reviewIncomplete: true,
        error: 'Independent review incomplete: retry review after fixing missing evidence; do not regenerate code or acceptance scripts.',
      },
    });
  }
  if (review.routing === 'accepted') {
    const evidenceIndex = buildEvidenceIndexMarkdown({
      requirements: opts.requirements,
      candidateCommit: opts.candidateCommit,
      sourceHash,
      httpHash: scripts.httpHash,
      browserHash: scripts.browserHash,
      executionResult: execution,
      reviewResult: review,
    });
    return buildAcceptanceOutcome({
      ...base,
      status: 'passed',
      routing: 'accepted',
      evidenceIndex,
    });
  }
  if (review.routing === 'rework_code') {
    return buildAcceptanceOutcome({
      ...base,
      status: 'failed',
      routing: 'rework_code',
    });
  }
  return null;
}

/**
 * Full independent acceptance & 3-category routing loop on a frozen candidate snapshot.
 * Explicitly separates Automated API Testing (`api_test`), End-to-End Integration (`e2e_test`),
 * and Parallel Independent Review (`review`) with per-round Markdown review reports.
 */
export async function runAgenticAcceptance(options = {}) {
  const opts = resolveAcceptanceOptions(options);
  const validatedFiles = validateWebDeliverySources(opts.candidateFiles);
  const sourceHash = computeSourceHash(validatedFiles);
  await mkdir(opts.rootDir, { recursive: true, mode: 0o700 });
  const canonicalRoot = await realpath(opts.rootDir);
  const workspace = await mkdtemp(path.join(canonicalRoot, 'agentic-verify-'));
  const allReceipts = [];

  try {
    await installWebShell({ workspace });
    await applyProjectFiles({ workspace, files: validatedFiles });
    await verifyWebShell({ workspace });

    let scripts = opts.previousScripts;
    let testFeedback = null;
    let lastExecution = null;
    let lastReview = null;
    let previousGapKeys = null;
    let stalledSameCandidate = false;
    const rounds = [];

    for (let round = 1; round <= opts.maxTestRounds; round += 1) {
      opts.signal?.throwIfAborted();
      const roundResult = await executeAcceptanceRound({
        opts,
        workspace,
        canonicalRoot,
        validatedFiles,
        sourceHash,
        scripts,
        testFeedback,
        rounds,
        allReceipts,
        round,
      });
      scripts = roundResult.scripts;
      opts.coverageBaseline = extendCoverageBaseline(opts.coverageBaseline, scripts);
      lastExecution = roundResult.execution;
      lastReview = roundResult.review;
      rounds.push({ round, execution: lastExecution, review: lastReview });

      const terminal = resolveRoundDecision({
        opts,
        sourceHash,
        scripts,
        execution: lastExecution,
        review: lastReview,
        rounds,
        allReceipts,
      });
      if (terminal) return terminal;

      // routing === 'reverify_same_candidate' (test script defect or verification_gap)
      const gapKeys = lastExecution.scriptSyntaxError
        ? ''
        : lastReview.blockingVerificationGaps.map(i => i.key).sort().join('|');
      if (previousGapKeys && previousGapKeys === gapKeys) {
        stalledSameCandidate = true;
        break;
      }
      previousGapKeys = gapKeys;
      testFeedback = {
        issues: lastReview.blockingVerificationGaps,
        httpFailures: lastExecution.http.failures,
        browserFailures: lastExecution.browserSuite.failures,
        rejectedSyntaxDrafts: scripts.syntaxDrafts,
      };
    }

    return buildAcceptanceOutcome({
      status: 'failed',
      routing: stalledSameCandidate ? 'stalled' : 'verification_failed',
      candidateCommit: opts.candidateCommit,
      sourceHash,
      scripts,
      execution: lastExecution,
      review: lastReview,
      rounds,
      stalled: stalledSameCandidate,
      receipts: allReceipts,
    });
  } finally {
    await rm(workspace, { recursive: true, force: true }).catch(() => {});
  }
}
