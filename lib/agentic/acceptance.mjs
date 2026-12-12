import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles } from '../runtime/project-files.mjs';
import { installWebShell, validateWebDeliverySources, verifyWebShell } from '../runtime/web-delivery.mjs';
import { startWebRuntime } from '../runtime/web-runtime.mjs';
import { computeSourceHash } from './coder.mjs';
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
  validateAcceptanceScript,
} from './acceptance/validation.mjs';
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

function createVerificationChat(llm, signal, tracer, receipts) {
  return async opts => {
    const res = await llm.chat({ ...opts, signal, role: 'verification' });
    if (res.receipt) receipts.push(res.receipt);
    tracer?.recordPrompt('api_test', {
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

async function generateSingleAcceptanceScript(chat, systemPrompt, baseUserPrompt, kind) {
  const res = await chat({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: buildSingleScriptUserPrompt(baseUserPrompt, kind) },
    ],
    jsonMode: true,
    maxOutputTokens: 8192,
    purpose: `generate_${kind}_script`,
  });
  const parsed = extractJsonObject(res.content);
  const key = kind === 'http' ? 'httpTestCode' : 'browserTestCode';
  return {
    code: typeof parsed[key] === 'string' ? parsed[key] : '',
    coverageSummary: typeof parsed.coverageSummary === 'string' ? parsed.coverageSummary : '',
  };
}

async function parseOrFallbackScripts(response, generateSingleScript) {
  try {
    if (response.finishReason === 'length') throw new Error('truncated');
    return extractJsonObject(response.content);
  } catch {
    const httpPart = await generateSingleScript('http');
    const browserPart = await generateSingleScript('browser');
    return {
      coverageSummary: [httpPart.coverageSummary, browserPart.coverageSummary].filter(Boolean).join(' | '),
      httpTestCode: httpPart.code,
      browserTestCode: browserPart.code,
    };
  }
}

function checkRelaxationErrors(previousScripts, httpTestCode, browserTestCode) {
  if (!previousScripts) return [];
  const errors = [];
  try { assertNoScriptRelaxation(previousScripts.httpTestCode, httpTestCode, 'http'); }
  catch (err) { errors.push(err.message); }
  try { assertNoScriptRelaxation(previousScripts.browserTestCode, browserTestCode, 'browser'); }
  catch (err) { errors.push(err.message); }
  return errors;
}

function validateGeneratedScripts(parsed, previousScripts) {
  const httpTestCode = typeof parsed.httpTestCode === 'string' ? parsed.httpTestCode : '';
  const browserTestCode = typeof parsed.browserTestCode === 'string' ? parsed.browserTestCode : '';
  const coverageSummary = typeof parsed.coverageSummary === 'string' ? parsed.coverageSummary : '';
  const httpCheck = validateAcceptanceScript(httpTestCode, 'http');
  const browserCheck = validateAcceptanceScript(browserTestCode, 'browser');
  const relaxationErrors = (httpCheck.ok && browserCheck.ok)
    ? checkRelaxationErrors(previousScripts, httpTestCode, browserTestCode)
    : [];
  const errors = [...httpCheck.errors, ...browserCheck.errors, ...relaxationErrors];
  return {
    ok: httpCheck.ok && browserCheck.ok && !relaxationErrors.length,
    httpTestCode,
    browserTestCode,
    coverageSummary,
    errors,
  };
}

export async function generateAcceptanceScripts({
  llm,
  requirements,
  spec = null,
  testPlan = null,
  candidateFiles,
  previousScripts = null,
  feedback = null,
  tracer = null,
  signal,
} = {}) {
  const receipts = [];
  const chat = createVerificationChat(llm, signal, tracer, receipts);
  const systemPrompt = buildAcceptanceTestSystemPrompt();
  const baseUserPrompt = buildAcceptanceTestUserPrompt({
    requirements,
    spec,
    testPlan,
    candidateFiles,
    previousScripts,
    feedback,
  });
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: baseUserPrompt },
  ];
  const generateSingleScript = kind => generateSingleAcceptanceScript(chat, systemPrompt, baseUserPrompt, kind);

  let lastErrors = [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const response = await chat({
      messages,
      jsonMode: true,
      maxOutputTokens: 12288,
      purpose: previousScripts ? `revise_tests_${attempt}` : `generate_tests_${attempt}`,
    });
    const parsed = await parseOrFallbackScripts(response, generateSingleScript);
    const checked = validateGeneratedScripts(parsed, previousScripts);
    if (checked.ok) {
      return {
        httpTestCode: checked.httpTestCode,
        browserTestCode: checked.browserTestCode,
        coverageSummary: checked.coverageSummary,
        httpHash: createHash('sha256').update(checked.httpTestCode).digest('hex'),
        browserHash: createHash('sha256').update(checked.browserTestCode).digest('hex'),
        receipts,
        usage: summarizeReceipts(receipts),
      };
    }
    lastErrors = checked.errors;
    tracer?.log('api_test', 'warn', 'static_guard', `生成的测试脚本未通过静态安全/反放宽校验（重试 ${attempt}/2）：${lastErrors.join('；')}`);
    messages.push({ role: 'assistant', content: response.content });
    messages.push({
      role: 'user',
      content: `Your generated test scripts failed static validation:\n- ${lastErrors.join('\n- ')}\nPlease fix these issues and return the complete JSON object again.`,
    });
  }
  throw new Error(`Independent Test Agent failed to produce valid test scripts: ${lastErrors.join('; ')}`);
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
    parallelReviewSeats: false,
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

function buildAcceptanceOutcome({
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

function recordHttpComplete({
  tracer,
  attempt,
  candidateCommit,
  sourceHash,
  runBrowser,
  httpScriptName,
  browserScriptName,
  scripts,
  httpResult,
}) {
  const rawLog = formatTestRawLog('自动化接口测试（HTTP + SQLite 重启持久化）', httpResult);
  tracer?.registerArtifact({
    nodeId: 'api_test',
    name: `http-test-log-r${attempt}.txt`,
    title: `自动化接口测试原始日志（第 ${attempt} 轮）`,
    stageId: 'export',
    kind: 'log',
    content: rawLog,
  });
  tracer?.finishNode('api_test', {
    status: httpResult.ok ? 'passed' : 'failed',
    summary: `自动化接口测试${httpResult.ok ? '全部通过' : '发现失败'}：${httpResult.passed} 通过 / ${httpResult.failed} 失败。`,
    testSuite: {
      kind: 'api_http_sqlite',
      scriptArtifact: httpScriptName,
      logArtifact: `http-test-log-r${attempt}.txt`,
      passed: httpResult.passed,
      failed: httpResult.failed,
      cases: httpResult.cases || [],
      failures: httpResult.failures || [],
      rawLog,
    },
    handoffToNext: buildHandoffContract({
      fromNode: 'api_test',
      toNode: 'e2e_test',
      summary: `自动化接口测试完成（${httpResult.passed} 通过 / ${httpResult.failed} 失败），交接至端到端集成验收（真实 Edge 双视口）。`,
      artifactHashes: { [httpScriptName]: scripts.httpHash },
      keyDecisions: (httpResult.cases || []).slice(0, 10).map(c => `${c.passed ? 'PASS' : 'FAIL'} ${c.name}`),
      nextPromptPreview: `独立副本重新初始化 SQLite 数据库并执行 ${browserScriptName}（桌面 1280×800 + 窄屏 390×844 Microsoft Edge）。`,
    }),
  });
  tracer?.startNode('e2e_test', {
    attempt,
    summary: runBrowser
      ? `第 ${attempt} 轮候选：启动全新隔离应用与真实 Microsoft Edge（桌面 1280×800 + 窄屏 390×844）执行端到端集成验收。`
      : '本环境未开启浏览器 E2E，跳过。',
    inputContext: {
      fromNode: 'api_test',
      candidateCommit,
      sourceHash,
      httpPassed: httpResult.passed,
      httpFailed: httpResult.failed,
      scriptArtifact: browserScriptName,
    },
  });
}

function recordBrowserComplete({
  tracer,
  attempt,
  candidateCommit,
  httpScriptName,
  browserScriptName,
  scripts,
  browserResult,
}) {
  const rawLog = formatTestRawLog('端到端集成验收（桌面 1280×800 + 窄屏 390×844 Edge）', browserResult);
  tracer?.registerArtifact({
    nodeId: 'e2e_test',
    name: `e2e-test-log-r${attempt}.txt`,
    title: `端到端集成测试原始日志（第 ${attempt} 轮）`,
    stageId: 'export',
    kind: 'log',
    content: rawLog,
  });
  tracer?.finishNode('e2e_test', {
    status: browserResult.skipped ? 'skipped' : (browserResult.ok ? 'passed' : 'failed'),
    summary: browserResult.skipped
      ? '端到端浏览器测试已按配置跳过。'
      : `端到端集成验收${browserResult.ok ? '全部通过' : '发现失败'}：${browserResult.passed} 通过 / ${browserResult.failed} 失败。`,
    testSuite: {
      kind: 'e2e_browser_edge',
      scriptArtifact: browserScriptName,
      logArtifact: `e2e-test-log-r${attempt}.txt`,
      passed: browserResult.passed,
      failed: browserResult.failed,
      cases: browserResult.cases || [],
      failures: browserResult.failures || [],
      rawLog,
    },
    handoffToNext: buildHandoffContract({
      fromNode: 'e2e_test',
      toNode: 'review',
      summary: '将冻结源码、独立测试脚本和执行记录交给代码审查 Agent。',
      artifactHashes: { [httpScriptName]: scripts.httpHash, [browserScriptName]: scripts.browserHash },
      keyDecisions: [
        `候选提交：${candidateCommit}`,
        `E2E 结果：${browserResult.passed} 通过 / ${browserResult.failed} 失败`,
      ],
      nextPromptPreview: '对照原始需求、源码和实际测试结果，区分代码缺陷、测试缺口与文档建议。',
    }),
  });
}

function describeReviewNextStep(lastReview) {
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

function recordReviewComplete({ tracer, attempt, lastReview }) {
  const reportName = `review-report-r${attempt}.md`;
  tracer?.registerArtifact({
    nodeId: 'review',
    name: reportName,
    title: `独立代码审查报告（第 ${attempt} 轮）`,
    stageId: 'review',
    kind: 'markdown',
    content: lastReview.reportMarkdown,
  });
  const nextStep = describeReviewNextStep(lastReview);
  tracer?.finishNode('review', {
    status: lastReview.routing === 'accepted' ? 'passed' : 'failed',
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
    handoffToNext: buildHandoffContract({
      fromNode: 'review',
      toNode: nextStep.target,
      summary: nextStep.preview,
      artifactHashes: { [reportName]: createHash('sha256').update(lastReview.reportMarkdown).digest('hex') },
      keyDecisions: (lastReview.seats || []).map(s => `${s.title}: ${s.verdict}（${s.blockingCount} 阻塞）`),
      nextPromptPreview: nextStep.preview,
    }),
  });
}

async function ensureRoundScripts({ opts, validatedFiles, scripts, testFeedback, round, allReceipts }) {
  if (scripts && !testFeedback) return scripts;
  opts.onProgress({ phase: 'generate_tests', round });
  opts.tracer?.log(
    'api_test',
    'info',
    'generate_scripts',
    testFeedback
      ? '根据审查反馈修补独立测试脚本（反放宽门禁生效）…'
      : '独立测试 Agent 正在基于原始需求生成 HTTP 接口测试与 Edge E2E 测试脚本…',
  );
  const generated = await generateAcceptanceScripts({
    llm: opts.llm,
    requirements: opts.requirements,
    spec: opts.spec,
    testPlan: opts.testPlan,
    candidateFiles: validatedFiles,
    previousScripts: scripts,
    feedback: testFeedback,
    tracer: opts.tracer,
    signal: opts.signal,
  });
  allReceipts.push(...generated.receipts);
  opts.tracer?.log(
    'api_test',
    'success',
    'scripts_ready',
    `测试样例已生成并通过静态安全校验（覆盖说明：${generated.coverageSummary || '完整业务与持久化'}）。`,
  );
  return generated;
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
  const { attempt, candidateCommit, tracer, runBrowser } = opts;
  const httpScriptName = `http-tests-r${attempt}.test.mjs`;
  const browserScriptName = `e2e-tests-r${attempt}.test.mjs`;

  tracer?.startNode('api_test', {
    attempt,
    summary: `第 ${attempt} 轮候选（${String(candidateCommit || '').slice(0, 8)}）：准备并执行独立 HTTP/SQLite 自动化接口测试。`,
    inputContext: {
      fromNode: 'coding',
      candidateCommit,
      sourceHash,
      fileList: validatedFiles.map(f => f.path),
      reusingPreviousScripts: Boolean(scripts && !testFeedback),
    },
  });

  const activeScripts = await ensureRoundScripts({ opts, validatedFiles, scripts, testFeedback, round, allReceipts });
  tracer?.registerArtifact({
    nodeId: 'api_test',
    name: httpScriptName,
    title: `自动化接口测试样例（第 ${attempt} 轮 · http.test.mjs）`,
    stageId: 'export',
    kind: 'code',
    content: activeScripts.httpTestCode,
  });
  tracer?.registerArtifact({
    nodeId: 'e2e_test',
    name: browserScriptName,
    title: `端到端集成测试样例（第 ${attempt} 轮 · browser.test.mjs）`,
    stageId: 'export',
    kind: 'code',
    content: activeScripts.browserTestCode,
  });

  opts.onProgress({ phase: 'execute_tests', round });
  const execution = await runAcceptanceSuiteOnWorkspace({
    workspace,
    httpTestCode: activeScripts.httpTestCode,
    browserTestCode: activeScripts.browserTestCode,
    executable: opts.executable,
    startRuntime: opts.startRuntime,
    launchBrowser: opts.launchBrowser,
    runBrowser,
    signal: opts.signal,
    onHttpComplete: httpResult => recordHttpComplete({
      tracer, attempt, candidateCommit, sourceHash, runBrowser, httpScriptName, browserScriptName, scripts: activeScripts, httpResult,
    }),
    onBrowserComplete: browserResult => recordBrowserComplete({
      tracer, attempt, candidateCommit, httpScriptName, browserScriptName, scripts: activeScripts, browserResult,
    }),
  });

  const review = await reviewAcceptanceRound({
    opts, canonicalRoot, validatedFiles, sourceHash, activeScripts, execution, rounds, round,
  });
  allReceipts.push(...review.receipts);
  return { scripts: activeScripts, execution, review };
}

async function reviewAcceptanceRound({
  opts, canonicalRoot, validatedFiles, sourceHash, activeScripts, execution, rounds, round,
}) {
  const { attempt, candidateCommit, tracer, parallelReviewSeats } = opts;
  opts.onProgress({ phase: 'independent_review', round, allPassed: execution.allPassed });
  tracer?.startNode('review', {
    attempt,
    summary: parallelReviewSeats
      ? `第 ${attempt} 轮候选：启动并行审查，核对提交 ${String(candidateCommit || '').slice(0, 8)}。`
      : `第 ${attempt} 轮候选：启动独立审查 Agent。`,
    inputContext: {
      fromNode: 'e2e_test',
      candidateCommit,
      sourceHash,
      httpSummary: `${execution.http.passed} passed / ${execution.http.failed} failed`,
      e2eSummary: `${execution.browserSuite.passed} passed / ${execution.browserSuite.failed} failed`,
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
    // The original independent reviewer sees the frozen candidate and both
    // current scripts on every round, including a test-only correction.
    previousCandidateFiles: parallelReviewSeats ? undefined : null,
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
  recordReviewComplete({ tracer, attempt, lastReview: review });
  return review;
}

function resolveRoundDecision({ opts, sourceHash, scripts, execution, review, rounds, allReceipts }) {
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
 * and independent review (`review`) with per-round Markdown review reports.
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
      const gapKeys = lastReview.blockingVerificationGaps.map(i => i.key).sort().join('|');
      if (previousGapKeys && previousGapKeys === gapKeys) {
        stalledSameCandidate = true;
        break;
      }
      previousGapKeys = gapKeys;
      testFeedback = {
        issues: lastReview.blockingVerificationGaps,
        httpFailures: lastExecution.http.failures,
        browserFailures: lastExecution.browserSuite.failures,
      };
    }

    return buildAcceptanceOutcome({
      status: 'failed',
      routing: stalledSameCandidate ? 'stalled' : 'rework_code',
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
