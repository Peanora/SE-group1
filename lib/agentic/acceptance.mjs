import { buildTargetedGapRepair } from './acceptance/browser-gaps.mjs';
import { deliverySnapshot } from './acceptance/delivery-evidence.mjs';
import { triageFocus } from './review/focus.mjs';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles } from '../runtime/project-files.mjs';
import { installWebShell, validateWebDeliverySources, verifyWebShell } from '../runtime/web-delivery.mjs';
import { startWebRuntime } from '../runtime/web-runtime.mjs';
import { computeSourceHash } from './coder.mjs';
import { findRegressions, issueSuite } from './review/decision.mjs';
import { disputedRegressions, reviewContext } from './review/concerns.mjs';
import { nodeRequirements } from './requirements-context.mjs';
import { testInventory } from './test-inventory.mjs';
import { buildHandoffContract } from './context.mjs';
import { estimateTokens } from './context-budget.mjs';
import { summarizeReceipts } from './llm.mjs';
import { checkScriptPart, compactHttpDraft, mergeScriptParts, planScriptBatches, splitScriptBatch } from './acceptance/batches.mjs';
import {
  buildAcceptanceTestSystemPrompt,
  buildAcceptanceTestUserPrompt,
} from './prompts/acceptance.mjs';
import {
  ACCEPTANCE_POLICY_HASH,
  ACCEPTANCE_POLICY_VERSION,
  assertNoBrowserRelaxation,
  assertNoHttpRelaxation,
  validateAcceptanceScript,
} from './acceptance/validation.mjs';
import { checkHealedCases, readE2ECheckpoint, verificationWindow } from './acceptance/e2e-resume.mjs';
import { authorBrowserTests as authorBrowserTestsMcp } from './acceptance/playwright-agents.mjs';
import { authorBrowserTestsDirect } from './acceptance/playwright-direct.mjs';
import { launchEdgeBrowser, runAcceptanceSuiteOnWorkspace, runBrowserStageOnWorkspace } from './acceptance/runner.mjs';
import {
  buildEvidenceIndexMarkdown,
  buildReviewReportMarkdown,
  markBugTrackerResolvedForRework,
  reviewCandidateAndTests,
  updateBugTracker,
} from './acceptance/review.mjs';
import { enforceMandatoryMatrixGate, findMatrixGapHttpBatches } from './acceptance/matrix-gap.mjs';
import { runMultiStackAcceptance } from './acceptance/multi-stack-acceptance.mjs';
import { planReviewRepair, reviseDisputedCases } from './acceptance/review-repair.mjs';

export {
  ACCEPTANCE_POLICY_HASH,
  ACCEPTANCE_POLICY_VERSION,
  assertNoBrowserRelaxation,
  assertNoHttpRelaxation,
  buildEvidenceIndexMarkdown,
  buildReviewReportMarkdown,
  markBugTrackerResolvedForRework,
  reviewCandidateAndTests,
  runAcceptanceSuiteOnWorkspace,
  updateBugTracker,
  validateAcceptanceScript,
};

function repairLog(notes = []) {
  return notes.map(n => '[HEAL] ' + n.name + ' · ' + n.before.slice(0, 10) + ' → ' + n.after.slice(0, 10) + '\n' + n.diagnosis);
}

function appendCaseLog(lines, c) {
  const state = c.skipped ? 'NOT RUN' : c.passed ? 'PASS' : 'FAIL';
  lines.push(`[${state}] ${c.name} (${c.durationMs ?? 0}ms)`);
  for (const item of c.requestLog ?? []) {
    lines.push(`  ${item.method} ${item.path} → ${item.status ?? '未完成'} · ${item.durationMs}ms`);
  }
  if (c.omittedRequests) lines.push('  另有 ' + c.omittedRequests + ' 次请求未展开。');
}

function formatTestRawLog(label, suite) {
  if (!suite) return '';
  const lines = [`=== ${label} (${suite.ok ? 'PASSED' : 'FAILED'}: ${suite.passed ?? 0} passed / ${suite.failed ?? 0} failed) ===`];
  for (const c of suite.cases || []) {
    appendCaseLog(lines, c);
  }
  for (const f of suite.failures || []) {
    lines.push(`\n--- FAILURE: ${f.name} ---\n${f.message}\n${f.stack || ''}`.trimEnd());
  }
  lines.push(...repairLog(suite.repairNotes));
  if (suite.stderr?.trim()) {
    lines.push(`\n--- STDERR ---\n${suite.stderr.trim()}`);
  }
  return lines.join('\n');
}

function createVerificationChat(llm, signal, tracer, receipts, node = 'api_test') {
  return async opts => {
    const res = await llm.chat({ ...opts, signal, role: 'verification', verificationNodeId: node });
    if (res.receipt) receipts.push(res.receipt);
    tracer?.recordPrompt(node, {
      role: 'verification',
      purpose: opts.purpose || 'generate_tests',
      model: res.receipt?.model,
      messages: opts.messages,
      responsePreview: res.content || res.toolCalls?.map(c => c.name).join(', '),
      durationMs: res.receipt?.durationMs,
      inputTokens: res.receipt?.inputTokens,
      outputTokens: res.receipt?.outputTokens,
    });
    return res;
  };
}

function extractHttpScript(content) {
  const code = content.trim().replace(/^```(?:javascript|js|mjs)?\s*\n([\s\S]*?)\n```$/iu, '$1').trim();
  // Older compatible clients can still return a named code field.
  if (/^\{\s*"/u.test(code)) return JSON.parse(code).httpTestCode ?? '';
  return code;
}

function batchLabel(batch) {
  return [batch.kind, ...(batch.ids ?? []), ...(batch.viewports ?? [])].join(' ');
}

function checkedModule(response, batch, coverage) {
  const code = extractHttpScript(response.content);
  const { tree, names } = checkScriptPart(code, batch);
  coverage.titles.push(...names);
  return { batch, code: coverage.seen ? compactHttpDraft(code, tree, coverage.seen) : code };
}

async function generatePart(chat, input, batch, previousCode, index, coverage) {
  const label = batchLabel(batch);
  const verb = previousCode ? 'revise' : 'generate';
  const messages = [
    { role: 'system', content: buildAcceptanceTestSystemPrompt() },
    { role: 'user', content: buildAcceptanceTestUserPrompt({ ...input, batch, previousCode, covered: coverage.titles }) },
  ];
  const purpose = verb + '_http_script_' + index;
  for (let attempt = 1; ; attempt += 1) {
    input.signal?.throwIfAborted();
    const response = await chat({ messages, jsonMode: false, maxOutputTokens: 12288, useConfiguredReasoning: true, purpose });
    if (response.finishReason === 'length' || response.receipt?.finishReason === 'length') {
      if (input.failFast) throw new Error('阶段用例输出截断 ' + label);
      const smaller = splitScriptBatch(batch, input.spec);
      if (!smaller.length) throw new Error('Acceptance script truncated (length), cannot split further: ' + label);
      input.tracer?.log('api_test', 'warn', 'split_script', label + ' 输出被截断，仅拆分当前批次。');
      const parts = [];
      for (const [i, child] of smaller.entries()) {
        parts.push(...await generatePart(chat, input, child, null, index + '.' + (i + 1), coverage));
      }
      return parts;
    }
    try {
      return [checkedModule(response, batch, coverage)];
    } catch (err) {
      if (input.failFast || attempt === 2) throw new Error('Invalid acceptance script (' + label + '): ' + err.message);
      input.tracer?.log('api_test', 'warn', 'static_guard', label + ' 校验失败：' + err.message);
      messages.push({ role: 'assistant', content: response.content }, {
        role: 'user', content: 'Correct this batch only. Return a complete JS module. Validation error: ' + err.message,
      });
    }
  }
}

function assembleHttpSuite(parts) {
  const code = mergeScriptParts(parts.map(part => part.code));
  const check = validateAcceptanceScript(code, 'http');
  if (!check.ok) throw new Error(check.errors.join(' '));
  return code;
}

function unaffectedSuite(feedback, kind) {
  const targets = new Set((feedback?.issues ?? []).map(issueSuite));
  const other = kind === 'http' ? 'browser' : 'http';
  return targets.size === 1 && targets.has(other) && !feedback?.[kind + 'Failures']?.length;
}

// Only lock unaffected groups when every failed case names exactly one module
// and the review did not ask for additional coverage outside those failures.
function referencesFailure(issue, failures) {
  if (issueSuite(issue) !== 'http') return false;
  const text = JSON.stringify(issue);
  if (failures.some(({ name }) => text.includes(name))) return true;
  const ids = text.match(/\b(?:TM|TC)-[\w-]+/gu);
  return ids?.length && ids.every(id => failures.some(({ name }) => name?.match(/\b(?:TM|TC)-[\w-]+/gu)?.includes(id)));
}

function affectedBatches(parts, feedback) {
  const failures = feedback?.httpFailures ?? [];
  if (!parts.every(p => p.code)) return null;
  if (!failures.length) return findMatrixGapHttpBatches(parts, feedback);
  const names = parts.map(p => testInventory(p.code).names);
  const affected = new Set();
  for (const { name } of failures) {
    const group = names.map((titles, i) => titles.includes(name) ? i : -1).filter(i => i >= 0);
    if (group.length !== 1) return null;
    affected.add(group[0]);
  }
  for (const issue of feedback.issues ?? []) {
    if (issueSuite(issue) === 'browser') continue;
    if (!referencesFailure(issue, failures)) return null;
  }
  return affected;
}

// E2E generation requires a running browser and happens after the HTTP stage.
const digestDraft = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

function restoreHttpParts(input, planned, coverage) {
  const { spec, candidateFiles, requirementsBaseline, feedback, httpDraft: draft } = input;
  const key = digestDraft({ spec, candidateFiles, requirementsBaseline, planned, feedback: feedback ?? null });
  if (draft && draft.key === key && draft.completed <= planned.length && Array.isArray(draft.parts)
    && draft.signature === digestDraft([key, draft.completed, draft.parts])) {
    for (const part of draft.parts) {
      const { tree, names } = checkScriptPart(part.code, part.batch, { restored: true });
      coverage.titles.push(...names);
      if (coverage.seen) compactHttpDraft(part.code, tree, coverage.seen);
    }
    input.tracer?.log('api_test', 'info', 'http_resume', '恢复已校验的接口脚本批次 ' + draft.completed + ' / ' + planned.length + '。');
    return { key, parts: [...draft.parts], completed: draft.completed };
  }
  if (draft) input.tracer?.log('api_test', 'warn', 'http_stale', '接口草稿与当前源码或测试计划不匹配，重新生成本轮脚本。');
  return { key, parts: [], completed: 0 };
}

async function saveHttpParts(input, key, parts, completed, total) {
  if (!input.onHttpDraft) return;
  input.tracer?.log('api_test', 'info', 'http_batch', '接口脚本批次 ' + completed + ' / ' + total + ' 已保存。');
  await input.onHttpDraft({
    key, completed, parts: [...parts], feedback: input.feedback ?? null,
    signature: digestDraft([key, completed, parts]),
  });
}

function retainedBrowser(previous, feedback) {
  if (!unaffectedSuite(feedback, 'browser') || !validateAcceptanceScript(previous?.browserTestCode, 'browser').ok) return { browserTestCode: '' };
  return { browserTestCode: previous.browserTestCode, browserTitles: previous.browserTitles };
}

function caseMessages(input, part, issue) {
  const context = buildAcceptanceTestUserPrompt({
    ...input, batch: part.batch, previousCode: part.code, feedback: { issues: [issue], httpFailures: input.feedback.httpFailures },
  });
  return [
    { role: 'system', content: buildAcceptanceTestSystemPrompt() + '\nFor this focused repair, the controller keeps the complete module. Return exactly ONE replacement test(...) statement, including its full callback. No imports or top-level helpers. Preserve all tags of this case, setup, inputs, interactions, readbacks, and unrelated assertions. Add explicit assertions for the corrected outcomes. Use local helpers inside the callback when needed. Verify all pages when a list is paginated. Never change an expected value just to match a response.' },
    { role: 'user', content: context + '\nOnly the following existing case is editable. Use a descriptive corrected title with the same IDs.\n' + JSON.stringify(issue.caseName) },
  ];
}

async function preparePart({ part, input, chat, affected, coverage, index }) {
  const { feedback, previousScripts } = input;
  if (feedback?.replay) {
    return [await reviseDisputedCases(part, input, chat, (source, issue) => caseMessages(input, source, issue))];
  }
  if (part.code && (unaffectedSuite(feedback, 'http') || (affected && !affected.has(index)))) {
    coverage.titles.push(...testInventory(part.code).names.filter(Boolean));
    return [part];
  }
  return generatePart(chat, input, part.batch, part.code ?? previousScripts?.httpTestCode, String(index + 1), coverage);
}

function collectCoveredTags(suites) {
  const tags = new Set();
  const names = [];
  let hasRestart = false;
  for (const suite of suites) {
    if (/\brestartApp\s*\(/u.test(suite.httpTestCode)) hasRestart = true;
    const inv = testInventory(suite.httpTestCode);
    for (const name of inv.names) {
      names.push(name);
      for (const m of name.matchAll(/\[([A-Za-z0-9_-]+)\]/gu)) tags.add(m[1].toUpperCase());
    }
  }
  return { tags, names, hasRestart };
}

function collectMissingHttpScope(planned, tags) {
  const missingIds = new Set();
  const missingRows = [];
  const missingRoutes = new Set();
  for (const part of planned) {
    if (part.batch.kind !== 'http') continue;
    for (const id of part.batch.ids ?? []) {
      if (!tags.has(String(id).toUpperCase())) missingIds.add(id);
    }
    for (const row of part.batch.rows ?? []) {
      if (row?.id && !tags.has(String(row.id).toUpperCase())) {
        missingRows.push(row);
        if (row.reqId) missingIds.add(row.reqId);
      }
    }
    for (const route of part.batch.routes ?? []) missingRoutes.add(route);
  }
  return { missingIds, missingRows, missingRoutes };
}

function validStageHttpSuites(input) {
  if (input.previousScripts || input.feedback || !input.reuseStageHttp || !Array.isArray(input.stageSuites)) return [];
  return input.stageSuites.filter(s => s?.httpTestCode && s.policyHash === ACCEPTANCE_POLICY_HASH
    && validateAcceptanceScript(s.httpTestCode, 'http').ok);
}

function buildStageDeltaBatch(input, missingIds, missingRows, missingRoutes, needRestart) {
  const fallbackIds = missingIds.size ? [...missingIds] : (input.spec?.requirements ?? []).slice(-1).map(r => r.id);
  return {
    kind: 'http', ids: fallbackIds, routes: [...missingRoutes], rows: missingRows,
    ...(needRestart ? { persistence: true } : {}),
  };
}

function buildStageReusePlan(input, planned, coverage) {
  const valid = validStageHttpSuites(input);
  if (!valid.length) return null;
  const { tags, names, hasRestart } = collectCoveredTags(valid);
  const reusedParts = valid.map(s => ({
    batch: { kind: 'http', ids: s.requirementIds ?? [], stageId: s.id },
    code: s.httpTestCode,
  }));
  coverage.titles.push(...names);
  const { missingIds, missingRows, missingRoutes } = collectMissingHttpScope(planned, tags);
  const needRestart = Boolean(input.spec?.persistenceRequired && !hasRestart);
  if (!missingIds.size && !missingRows.length && !needRestart) {
    input.tracer?.log?.('api_test', 'info', 'reuse_stage_http',
      `已复用 ${valid.length} 个阶段已验证 HTTP 测试集（覆盖全部接口需求与矩阵，0 次重复生成），直接合并重跑全量回归。`);
    return { reusedParts, deltaBatches: [] };
  }
  const deltaBatch = buildStageDeltaBatch(input, missingIds, missingRows, missingRoutes, needRestart);
  input.tracer?.log?.('api_test', 'info', 'reuse_stage_http_delta',
    `已复用 ${valid.length} 个阶段已验证 HTTP 测试集，仅补充 ${missingRows.length} 项增量矩阵用例${needRestart ? '与重启持久化验证' : ''}。`);
  return { reusedParts, deltaBatches: [{ batch: deltaBatch }] };
}

export async function generateAcceptanceScripts(input = {}) {
  const { llm, signal, tracer, previousScripts, feedback } = input;
  const receipts = [];
  const chat = createVerificationChat(llm, signal, tracer, receipts);
  const planned = previousScripts?.parts ?? planScriptBatches({ ...input, nativeAgent: Boolean(llm?.verificationNative || llm?.nativeAgent) }).map(batch => ({ batch }));
  const coverage = { titles: [], seen: previousScripts ? null : new Map() };
  const reuse = buildStageReusePlan(input, planned, coverage);
  let parts;
  if (reuse) {
    parts = [...reuse.reusedParts];
    for (const [index, part] of reuse.deltaBatches.entries()) {
      parts.push(...await preparePart({ part, input, chat, affected: null, coverage, index }));
    }
  } else {
    const restored = restoreHttpParts(input, planned, coverage);
    parts = restored.parts;
    const total = planned.filter(part => part.batch.kind === 'http').length;
    const affected = affectedBatches(planned, feedback);
    for (const [index, part] of planned.entries()) {
      if (index < restored.completed) continue;
      if (part.batch.kind !== 'http') continue;
      parts.push(...await preparePart({ part, input, chat, affected, coverage, index }));
      await saveHttpParts(input, restored.key, parts, index + 1, total);
    }
  }
  const httpTestCode = assembleHttpSuite(parts);
  const browser = retainedBrowser(previousScripts, feedback);
  return {
    httpTestCode, ...browser,
    coverageSummary: parts.map(part => batchLabel(part.batch)).join(' / '),
    httpHash: createHash('sha256').update(httpTestCode).digest('hex'),
    browserHash: createHash('sha256').update(browser.browserTestCode).digest('hex'),
    parts, receipts, usage: summarizeReceipts(receipts),
  };
}

function resolveAcceptanceOptions(options = {}) {
  const useMcp = options.browserAuthoringMode === 'mcp'
    || (!options.browserAuthoringMode && process.env.TASKFLOW_PLAYWRIGHT_AUTHORING === 'mcp');
  const defaults = {
    spec: null,
    requirementCoverage: null,
    testPlan: null,
    staticAudit: null,
    bugTracker: [],
    executable: process.env.EXECUTION_SANDBOX_EXE,
    startRuntime: startWebRuntime,
    launchBrowser: launchEdgeBrowser,
    authorBrowser: useMcp ? authorBrowserTestsMcp : authorBrowserTestsDirect,
    runBrowserStage: runBrowserStageOnWorkspace,
    runBrowser: true,
    parallelReviewSeats: false,
    maxTestRounds: 2,
    followNewFailures: options.maxTestRounds == null,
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
    ...(scripts.reviewGaps?.length ? { reviewGaps: scripts.reviewGaps } : {}),
    ...(scripts.replayEvidence ? { replayEvidence: scripts.replayEvidence } : {}),
    ...(scripts.parts?.length ? { parts: scripts.parts } : {}),
    httpTestCode: scripts.httpTestCode,
    browserTestCode: scripts.browserTestCode,
    browserTitles: scripts.browserTitles,
    ...(scripts.browserDraft ? { browserDraft: scripts.browserDraft } : {}),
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
      summary: `自动化接口测试完成（${httpResult.passed} 通过 / ${httpResult.failed} 失败），交接至端到端集成验收（真实 Edge 桌面）。`,
      artifactHashes: { [httpScriptName]: scripts.httpHash },
      keyDecisions: (httpResult.cases || []).slice(0, 10).map(c => `${c.passed ? 'PASS' : 'FAIL'} ${c.name}`),
      nextPromptPreview: `独立副本重新初始化 SQLite 数据库并执行 ${browserScriptName}（桌面 1280×800 Microsoft Edge）。`,
    }),
  });
}


function startBrowserTrace({ tracer, attempt, candidateCommit, sourceHash, runBrowser, browserScriptName, httpResult }) {
  tracer?.startNode('e2e_test', {
    attempt,
    summary: runBrowser
      ? `第 ${attempt} 轮候选：启动全新隔离应用与真实 Microsoft Edge（桌面 1280×800）执行端到端集成验收。`
      : '本环境未开启浏览器 E2E，跳过。',
    inputContext: {
      fromNode: 'api_test',
      reusedHttp: Boolean(httpResult.reused),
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
  const rawLog = formatTestRawLog('端到端集成验收（桌面 1280×800 Edge）', browserResult);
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
      : `端到端集成验收${browserResult.ok ? '全部通过' : '发现失败'}：${browserResult.passed} 通过 / ${browserResult.failed} 失败 / ${browserResult.notRun ?? 0} 未执行。`,
    testSuite: {
      kind: 'e2e_browser_edge',
      runner: browserResult.runner,
      browserTitles: scripts.browserTitles,
      notRun: browserResult.notRun ?? 0,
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
    const suites = new Set((lastReview.blockingVerificationGaps ?? []).map(issueSuite));
    const target = suites.size === 1 && suites.has('browser') ? 'e2e_test' : 'api_test';
    return {
      target,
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
      complete: lastReview.complete,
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
  if (scripts?.httpTestCode && (!testFeedback || unaffectedSuite(testFeedback, 'http'))) return scripts;
  opts.onProgress({ phase: 'generate_tests', round });
  opts.tracer?.log(
    'api_test',
    'info',
    'generate_scripts',
    testFeedback
      ? '根据审查反馈修订 HTTP 接口测试，核对用例和断言数量…'
      : '独立测试 Agent 正在基于原始需求生成 HTTP 接口测试脚本…',
  );
  const generated = await generateAcceptanceScripts({
    llm: opts.llm,
    failFast: opts.failFast === true,
    stageSuites: opts.stageSuites,
    reuseStageHttp: opts.reuseStageHttp,
    requirements: nodeRequirements({ effectiveRequirements: opts.requirements, nodeNotes: opts.nodeNotes }, 'api_test'),
    spec: opts.spec,
    requirementCoverage: opts.requirementCoverage ?? null,
    requirementsBaseline: opts.requirementsBaseline,
    testPlan: opts.testPlan,
    candidateFiles: validatedFiles,
    previousScripts: scripts,
    httpDraft: round === 1 ? opts.httpDraft : null,
    onHttpDraft: opts.onHttpDraft,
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

function currentBrowserDraft(round, opts, prior) {
  const restored = round === 1 ? opts.resumeStage : null;
  return restored?.draft ?? restored?.scripts?.browserDraft ?? prior?.browserDraft;
}

function repairOptions(draft, checkpoint, native, code) {
  if (draft?.mode === 'repair') return { cases: draft.cases, titles: draft.titles, resumeCode: draft.resumeCode };
  if (!checkpoint) return {};
  return { cases: checkpoint.browser.cases, titles: checkpoint.browser.browserTitles, resumeCode: native ? code : null };
}

function isSameBrowserCandidate(previous, candidateCommit, sourceHash) {
  const sameCommit = !previous?.candidateCommit || !candidateCommit || previous.candidateCommit === candidateCommit;
  const sameSource = !previous?.sourceHash || previous.sourceHash === sourceHash;
  return sameCommit && sameSource;
}

function canReuseBrowserScripts(native, draft, checkpoint, feedback) {
  return native && !draft && !checkpoint && (!feedback || unaffectedSuite(feedback, 'browser'));
}

function browserFeedback(checkpoint, feedback) {
  if (!checkpoint) return feedback;
  const issues = checkpoint.browser.issues ?? feedback?.issues;
  return { browserFailures: checkpoint.browser.failures, ...(issues ? { issues } : {}) };
}

function reusablePreAuthoredBrowser(opts, feedback, checkpoint, round, candidateSourceHash) {
  if (round !== 1 || feedback || checkpoint) return null;
  const pre = opts.preAuthoredBrowser;
  if (!pre?.browserTestCode || pre.sourceHash !== candidateSourceHash) return null;
  if (pre.candidateCommit && opts.candidateCommit && pre.candidateCommit !== opts.candidateCommit) return null;
  if (!validateAcceptanceScript(pre.browserTestCode, 'browser').ok) return null;
  return pre;
}

async function prepareBrowserScripts({ opts, validatedFiles, scripts, prior, feedback, checkpoint, allReceipts, round, apiExecution }) {
  const previous = prior?.browserTestCode ? prior : opts.resumeStage?.scripts;
  const previousCode = previous?.browserTestCode;
  const native = validateAcceptanceScript(previousCode, 'browser').ok;
  const draft = currentBrowserDraft(round, opts, prior);
  const sourceHash = createHash('sha256').update(JSON.stringify(validatedFiles)).digest('hex');
  const candidateSourceHash = computeSourceHash(validatedFiles);
  if (canReuseBrowserScripts(native, draft, checkpoint, feedback)) {
    const applicationFailures = isSameBrowserCandidate(previous, opts.candidateCommit, sourceHash)
      ? previous.applicationFailures
      : [];
    return {
      ...scripts, browserTestCode: previousCode, browserHash: previous.browserHash, browserTitles: previous.browserTitles,
      sourceHash, candidateCommit: opts.candidateCommit, applicationFailures,
    };
  }
  const preAuthored = reusablePreAuthoredBrowser(opts, feedback, checkpoint, round, candidateSourceHash);
  if (preAuthored) {
    opts.tracer?.log?.('e2e_test', 'info', 'reuse_preauthored_browser',
      '已复用终期并行预生成的 Playwright 浏览器脚本（0 次重复生成），直接进入干净隔离环境执行。');
    return {
      ...scripts,
      browserTestCode: preAuthored.browserTestCode,
      browserHash: preAuthored.browserHash,
      browserTitles: preAuthored.browserTitles,
      browserDraft: preAuthored.browserDraft,
      applicationFailures: preAuthored.applicationFailures,
      repairNotes: preAuthored.repairNotes,
      pending: preAuthored.pending,
      unresolvedCases: preAuthored.unresolvedCases,
      sourceHash,
      candidateCommit: opts.candidateCommit,
    };
  }
  const { tracer, llm, signal } = opts;
  const chat = createVerificationChat(llm, signal, tracer, allReceipts, 'e2e_test');
  const batch = planScriptBatches(opts).find(b => b.kind === 'browser');
  opts.onProgress({ phase: 'playwright_agents', round, healing: Boolean(previousCode) });
  const { code: browserTestCode, titles: browserTitles, applicationFailures, pending, browserDraft, repairNotes, unresolvedCases } = await opts.authorBrowser({
    ...opts, candidateFiles: validatedFiles, chat, batch, draft, retryNote: opts.nodeNotes?.e2e_test,
    feedback: browserFeedback(checkpoint, feedback),
    delivery: deliverySnapshot(validatedFiles, apiExecution.http, apiExecution.sourceHash, scripts.httpTestCode),
    ...repairOptions(draft, checkpoint, native, previousCode),
  });
  return {
    ...scripts, browserTestCode, browserTitles, browserDraft, applicationFailures, repairNotes, pending, unresolvedCases, sourceHash, candidateCommit: opts.candidateCommit,
    browserHash: createHash('sha256').update(browserTestCode).digest('hex'),
    coverageSummary: [scripts.coverageSummary, batchLabel(batch)].filter(Boolean).join(' / '),
  };
}

function runOptions(opts, workspace, scripts) {
  return {
    testPlan: opts.testPlan,
    workspace, httpTestCode: scripts.httpTestCode, browserTestCode: scripts.browserTestCode, browserTitles: scripts.browserTitles,
    executable: opts.executable, startRuntime: opts.startRuntime, launchBrowser: opts.launchBrowser,
    runBrowser: opts.runBrowser, signal: opts.signal,
  };
}

async function runHttpStage(input, trace) {
  const { opts, workspace, validatedFiles, scripts, testFeedback, round } = input;
  const { tracer, attempt, candidateCommit, sourceHash, httpScriptName } = trace;
  tracer?.startNode('api_test', {
    attempt,
    summary: `第 ${attempt} 轮候选（${String(candidateCommit || '').slice(0, 8)}）：准备并执行独立 HTTP/SQLite 自动化接口测试。`,
    inputContext: { fromNode: 'coding', candidateCommit, sourceHash, fileList: validatedFiles.map(f => f.path),
      reusingPreviousScripts: Boolean(scripts && !testFeedback) },
  });
  const prepared = await ensureRoundScripts(input);
  const active = testFeedback?.replay ? { ...prepared, replayEvidence: {
    ...testFeedback.replay, candidateCommit, sourceHash, issues: testFeedback.issues,
  } } : prepared;
  tracer?.registerArtifact({
    nodeId: 'api_test', name: httpScriptName, title: `自动化接口测试样例（第 ${attempt} 轮 · http.test.mjs）`,
    stageId: 'export', kind: 'code', content: active.httpTestCode,
  });
  opts.onProgress({ phase: 'execute_tests', round });
  const execution = await runAcceptanceSuiteOnWorkspace({
    ...runOptions(opts, workspace, active), runBrowser: false,
    onHttpComplete: httpResult => {
      httpResult.regressions = findRegressions(opts.previousAttempt, candidateCommit, active.httpHash, httpResult.failures);
      const disputed = disputedRegressions(opts.previousAttempt, httpResult);
      if (disputed.length) httpResult.disputed = disputed;
      if (httpResult.regressions.length) tracer?.log('api_test', 'error', 'regression',
        '同一组用例在新版本产生了 ' + httpResult.regressions.length + ' 项回归。', httpResult.regressions.join('\n'));
      recordHttpComplete({ ...trace, scripts: active, httpResult });
    },
  });
  if (!execution.sourceUnchanged || !execution.terminationConfirmed || execution.sourceHash !== sourceHash) {
    throw new Error('HTTP stage failed workspace integrity or shutdown checks.');
  }
  return { active, execution };
}

// A clean replay cannot erase an observed error while the same candidate was
// being exercised by MCP. Mark that concrete case failed and keep the diagnostic.
function includeAuthoringFailures(suite, scripts) {
  if (!scripts.applicationFailures?.length) return;
  suite.ok = false;
  suite.applicationFailures = scripts.applicationFailures;
  for (const failure of scripts.applicationFailures) {
    const match = suite.cases.find(item => item.name === failure.name);
    if (match?.passed) {
      match.passed = false;
      match.replayPassed = true;
      suite.passed--;
      suite.failed++;
    }
    if (!suite.failures.some(item => item.name === failure.name && item.message.includes(failure.message.split('\n')[0]))) {
      suite.failures.push(failure);
    }
  }
  for (const title of scripts.pending ?? []) {
    suite.cases.push({ name: title + ' (desktop)', title, project: 'desktop', passed: false, skipped: true });
    suite.notRun = (suite.notRun || 0) + 1;
  }
}

// A failure or targeted review gap within this acceptance loop already belongs to the same immutable
// candidate. Preserve plan IDs and unaffected passing blocks; re-run the entire CLI suite after editing only targeted cases.
function selectFailedCases({ scripts, rounds, testFeedback, opts, replay }) {
  const draft = currentBrowserDraft(rounds.length + 1, opts, scripts);
  if (draft?.mode === 'repair') return { browser: draft };
  if (replay) return buildTargetedGapRepair(replay.browserSuite, scripts, testFeedback.issues);
  const browser = rounds.at(-1)?.execution.browserSuite;
  if (scripts?.browserDraft || !browser?.cases?.length) return null;
  const { browserFailures = [], issues } = testFeedback ?? {};
  if (browserFailures.length && browser.cases.some(c => !c.passed && !c.skipped)) {
    return { browser: { cases: browser.cases, browserTitles: scripts.browserTitles, failures: browser.failures } };
  }
  return buildTargetedGapRepair(browser, scripts, issues);
}

function collectRepairNotes(rounds, active) {
  const notes = rounds.at(-1)?.execution.browserSuite.repairNotes ?? [];
  const all = [...notes, ...(active.repairNotes ?? [])];
  return [...new Map(all.map(row => [JSON.stringify([row.name, row.before, row.after]), row])).values()];
}

async function runBrowserStage(input, trace, api, checkpoint, preAuthored = null) {
  const { opts, workspace, validatedFiles, scripts: prior, testFeedback: feedback, allReceipts, round } = input;
  const { tracer, attempt, browserScriptName } = trace;
  const repair = checkpoint ?? selectFailedCases(input);
  const active = preAuthored
    ? { ...api.active, ...preAuthored, httpTestCode: api.active.httpTestCode, httpHash: api.active.httpHash }
    : await prepareBrowserScripts({
      opts, validatedFiles, scripts: api.active, prior, feedback, checkpoint: repair, allReceipts, round, apiExecution: api.execution,
    });
  tracer?.registerArtifact({
    nodeId: 'e2e_test', name: browserScriptName, title: `端到端集成测试样例（第 ${attempt} 轮 · browser.test.mjs）`,
    stageId: 'export', kind: 'code', content: active.browserTestCode,
  });
  opts.onProgress({ phase: 'execute_browser', round });
  const execution = await opts.runBrowserStage({
    ...runOptions(opts, workspace, active),
    runAllBrowserCases: Boolean(active.applicationFailures?.length || active.unresolvedCases?.length),
    onBrowserComplete: browserResult => {
      browserResult.repairNotes = collectRepairNotes(input.rounds, active);
      includeAuthoringFailures(browserResult, active);
      if (repair) checkHealedCases(repair.browser.cases, browserResult);
      recordBrowserComplete({ ...trace, scripts: active, browserResult });
    },
  }, api.execution.http);
  execution.processes.unshift(...api.execution.processes);
  return { active, execution };
}

async function saveBoundary(opts, nodeId, result) {
  if (!opts.onAcceptanceBoundary) return false;
  return opts.onAcceptanceBoundary({
    nodeId, candidateCommit: opts.candidateCommit,
    scripts: summarizeScripts(result.active), execution: result.execution,
  });
}

function requiresDeliveryInspection(testPlan) {
  const rows = testPlan?.testMatrix ?? [];
  return rows.some(r => /readDelivery|交付文档|文档追溯|delivery\s+doc/iu.test(`${r?.dimension || ''} ${r?.scenario || ''} ${r?.expectedResult || ''}`));
}

function canParallelizeApiAndE2e(opts, round, restored, checkpoint) {
  return Boolean(opts.parallelApiAndE2e && round === 1 && !restored && !checkpoint
    && opts.runBrowser && !opts.failFast && !requiresDeliveryInspection(opts.testPlan));
}

async function executeParallelTestStages(input, trace) {
  const { opts, validatedFiles, scripts: prior, testFeedback: feedback, allReceipts, round, sourceHash } = input;
  opts.tracer?.log?.('e2e_test', 'info', 'parallel_api_e2e', '终局 HTTP 接口验证与 Playwright 浏览器脚本生成并行启动。');
  startBrowserTrace({ ...trace, httpResult: { passed: 0, failed: 0, reused: false } });
  const placeholderApi = { http: { passed: 0, failed: 0, cases: [] }, sourceHash };
  const [api, preAuthored] = await Promise.all([
    runHttpStage(input, trace),
    prepareBrowserScripts({
      opts, validatedFiles, scripts: prior ?? {}, prior, feedback, checkpoint: null, allReceipts, round, apiExecution: placeholderApi,
    }),
  ]);
  if (await saveBoundary(opts, 'api_test', api)) return null;
  let result = api;
  if (!api.execution.scriptSyntaxError) {
    result = await runBrowserStage(input, trace, api, null, preAuthored);
  } else {
    recordBrowserComplete({ ...trace, scripts: api.active, browserResult: api.execution.browserSuite });
  }
  if (await saveBoundary(opts, 'e2e_test', result)) return null;
  return result;
}

async function executeTestStages(input, trace) {
  const { opts, round, sourceHash, scripts } = input;
  const restored = round === 1 ? opts.resumeStage : null;
  if (restored?.nodeId === 'e2e_test') return { active: restored.scripts, execution: restored.execution };
  const checkpoint = round === 1 && opts.resumeE2E ? readE2ECheckpoint(opts, sourceHash) : null;
  if (canParallelizeApiAndE2e(opts, round, restored, checkpoint)) {
    return executeParallelTestStages(input, trace);
  }
  let api;
  if (restored?.nodeId === 'api_test') {
    api = { active: restored.scripts, execution: restored.execution };
  } else if (checkpoint) {
    api = { active: scripts, execution: { http: checkpoint.http, processes: [] } };
  } else {
    api = await runHttpStage(input, trace);
    if (await saveBoundary(opts, 'api_test', api)) return null;
  }
  startBrowserTrace({ ...trace, httpResult: { ...api.execution.http, reused: Boolean(restored || checkpoint) } });
  let result = api;
  if (opts.runBrowser && !api.execution.scriptSyntaxError) {
    result = await runBrowserStage(input, trace, api, checkpoint);
  } else {
    recordBrowserComplete({ ...trace, scripts: api.active, browserResult: api.execution.browserSuite });
  }
  if (await saveBoundary(opts, 'e2e_test', result)) return null;
  return result;
}

function archiveReplay(trace, prior, plan) {
  const { tracer, attempt } = trace;
  if (!tracer) return;
  for (const [kind, nodeId, suite] of [['http', 'api_test', 'http'], ['browser', 'e2e_test', 'browserSuite']]) {
    const code = prior.active[kind + 'TestCode'];
    if (!code) continue;
    const label = kind === 'http' ? '接口' : '浏览器';
    const name = kind + '-replay-r' + attempt;
    tracer.registerArtifact({ nodeId, name: name + '.test.mjs', title: '修订前' + label + '脚本',
      kind: 'code', stageId: 'export', content: code });
    tracer.registerArtifact({ nodeId, name: name + '.txt', title: '修订前' + label + '复跑结果',
      kind: 'log', stageId: 'export', content: formatTestRawLog(label, prior.execution[suite]) });
  }
  tracer.log('api_test', 'info', 'review_repair',
    '旧脚本已在当前候选上复跑。重复确认的测试问题由独立验收修订，保留原始证据并重新执行验收。',
    plan.issues.map(i => i.key).join(' / '));
}

async function replayThenRepair(input, trace) {
  const first = await executeTestStages(input, trace);
  if (!first || input.round !== 1 || input.testFeedback || input.opts.maxTestRounds < 2) return first;
  const plan = planReviewRepair(first.active, first.execution);
  if (!plan) return first;
  archiveReplay(trace, first, plan);
  // Only the Verification agent can submit corrections. No coder, workspace
  // change or review override is involved. Run both suites again from scratch.
  const rerun = await executeTestStages({
    ...input, round: 2, testFeedback: plan, scripts: first.active, replay: first.execution,
  }, trace);
  if (rerun) rerun.execution.processes.unshift(...first.execution.processes);
  return rerun;
}

async function executeAcceptanceRound(input) {
  const { opts, canonicalRoot, validatedFiles, sourceHash, rounds, allReceipts, round } = input;
  const { attempt, candidateCommit, tracer, runBrowser } = opts;
  const trace = { attempt, candidateCommit, tracer, runBrowser, sourceHash,
    httpScriptName: 'http-tests-r' + attempt + '.test.mjs', browserScriptName: 'e2e-tests-r' + attempt + '.test.mjs' };
  const result = await replayThenRepair(input, trace);
  if (!result) return null;
  const { active: activeScripts, execution } = result;
  const review = await reviewAcceptanceRound({
    opts, canonicalRoot, validatedFiles, sourceHash, activeScripts, execution, rounds, round,
  });
  allReceipts.push(...review.receipts);
  return { scripts: activeScripts, execution, review };
}

const INCREMENTAL_REVIEW_MIN_TOKENS = 4_000;

function forceFullReview(opts, activeScripts, focus) {
  return opts.forceFullReview === true || Boolean(activeScripts?.replayEvidence)
    || Boolean(activeScripts?.reviewGaps?.length && !focus);
}

function resolvePreviousCandidateFiles(opts, validatedFiles, activeScripts, focus, execution) {
  if (opts.previousCandidateFiles !== undefined) return opts.previousCandidateFiles;
  // An unchanged test script can itself contain the reported defect.
  if (forceFullReview(opts, activeScripts, focus)) return null;
  if (focus) return undefined;
  if (execution?.allPassed && opts.stageReviewedBaseline?.files?.length) return opts.stageReviewedBaseline.files;
  if (opts.parallelReviewSeats || opts.incrementalReview === true) return undefined;
  return largeReviewCorpus(validatedFiles, activeScripts) ? undefined : null;
}

function reviewBaselineCommit(opts, execution) {
  return execution?.allPassed && opts.stageReviewedBaseline?.commit ? { baseCommit: opts.stageReviewedBaseline.commit } : {};
}

function largeReviewCorpus(validatedFiles, activeScripts) {
  let corpusTokens = estimateTokens(activeScripts?.httpTestCode || '') + estimateTokens(activeScripts?.browserTestCode || '');
  for (const file of validatedFiles || []) {
    corpusTokens += estimateTokens(file?.content || '');
    if (corpusTokens >= INCREMENTAL_REVIEW_MIN_TOKENS) return true;
  }
  return false;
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

  const focus = triageFocus(opts.previousAttempt, activeScripts, execution);
  const rawReview = await reviewCandidateAndTests({
    crossModuleContract: opts.crossModuleContract ?? opts.spec,
    triageFocus: focus,
    reviewPrefix: round === 1 ? opts.reviewPrefix : null,
    llm: opts.llm,
    requirements: nodeRequirements({ effectiveRequirements: opts.requirements, nodeNotes: opts.nodeNotes }, 'review'),
    candidateFiles: validatedFiles,
    requirementsBaseline: opts.requirementsBaseline,
    httpTestCode: activeScripts.httpTestCode,
    browserTestCode: activeScripts.browserTestCode,
    executionResult: execution,
    staticAudit: opts.staticAudit,
    bugTracker: opts.bugTracker,
    previousIssues: reviewContext(rounds.at(-1)?.review?.issues ??
      opts.previousAttempt?.review?.issues?.filter(item => item.severity === 'blocking'), activeScripts),
    parallelSeats: parallelReviewSeats,
    // Small single-shard candidates stay full inline; larger repos reuse the
    // prior complete review snapshot for incremental diff + contract review.
    previousCandidateFiles: resolvePreviousCandidateFiles(opts, validatedFiles, activeScripts, focus, execution),
    ...reviewBaselineCommit(opts, execution),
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
  const review = enforceMandatoryMatrixGate({
    review: rawReview,
    scripts: activeScripts,
    opts,
    sourceHash,
    execution,
    attempt,
    round,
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
  if (review.routing !== 'reverify_same_candidate') {
    return buildAcceptanceOutcome({
      ...base,
      status: 'failed',
      routing: review.routing || 'needs_triage',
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
  if (options?.stackProfile && !options.stackProfile.isLegacyNodeWeb) {
    return runMultiStackAcceptance(options);
  }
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
    let testFeedback = opts.httpDraft?.feedback ?? null;
    let lastExecution = null;
    let lastReview = null;
    const policy = verificationWindow(opts);
    const rounds = [];

    for (let round = 1; round <= policy.limit; round += 1) {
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
      if (!roundResult) return { status: 'paused', receipts: allReceipts };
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
      policy.evaluate(rounds);
      if (policy.stalled) break;
      testFeedback = {
        issues: lastReview.blockingVerificationGaps,
        httpFailures: lastExecution.http.failures,
        browserFailures: lastExecution.browserSuite.failures,
      };
    }

    return buildAcceptanceOutcome({
      status: 'failed',
      routing: 'stalled',
      candidateCommit: opts.candidateCommit,
      sourceHash,
      scripts,
      execution: lastExecution,
      review: lastReview,
      rounds,
      stalled: true,
      extra: { error: policy.stalled ? '连续两轮仍有相同的验收用例问题，已保留候选代码。'
        : '测试修订仍未通过，已保留候选代码。请从失败的测试节点继续。' },
      receipts: allReceipts,
    });
  } finally {
    await rm(workspace, { recursive: true, force: true }).catch(() => {});
  }
}
