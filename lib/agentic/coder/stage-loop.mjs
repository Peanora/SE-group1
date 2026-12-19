import { earlierTaskImpact, ownerRegressionGap, superviseTurn } from './supervision.mjs';
import { requestCodingTurn } from './reply-correction.mjs';
export { detectCrossTaskEditImpact, evaluateMidFlightSupervision } from './supervision.mjs';
import { browserHints } from './browser-hints.mjs';
import { runStaticAudit, staticBlockers } from '../static-audit.mjs';
import { safeTrace } from '../diagnostics.mjs';
import { buildAssistantMessage } from '../llm.mjs';
import { readProjectFiles, validateProjectFiles } from '../../runtime/project-files.mjs';
import { validateWebDeliverySources, verifyWebShell } from '../../runtime/web-delivery.mjs';
import { CODER_TOOLS, buildCoderSystemPrompt, buildCoderUserPrompt } from '../prompts/coder.mjs';
import { assessScopeProfile } from '../spec/scope-profile.mjs';
import { coderWindow } from './working-context.mjs';
import { estimateMessagesTokens } from '../context-budget.mjs';
import { computeSourceHash, scrubHostPaths, TEST_FILE_PATTERN } from './workspace.mjs';
import { runCandidateNodeTests, runRuntimeSmoke, runSyntaxCheck } from './self-check.mjs';
import { executeMultiStackSelfCheck } from './multi-stack-self-check.mjs';
import { isPathInWriteScope } from './parallel-plan.mjs';
import { missingDomIdHints } from './probe-diagnostics.mjs';
import { buildRescueUserPrompt } from './rescue.mjs';
import { dispatchCoderToolCall } from './tool-handlers.mjs';
import { runNativeStageTurn } from './native-stage.mjs';
import { runAcceptanceSuiteOnWorkspace } from '../acceptance/runner.mjs';
import { identifiesHttpCase } from '../review/decision.mjs';

function normalizeTestsResult(raw) {
  const skipped = Boolean(raw?.skipped);
  const ok = skipped ? false : Boolean(raw?.ok);
  const status = raw?.status ?? (skipped ? 'skipped' : (ok ? 'passed' : 'failed'));
  return {
    ...raw,
    ok,
    skipped,
    status,
    passed: Number(raw?.passed) || 0,
    failed: Number(raw?.failed) || 0,
    failures: Array.isArray(raw?.failures) ? raw.failures : [],
  };
}

function formatUnitTestSummary(tests) {
  if (tests.skipped) return tests.reason || '单元测试 跳过（无单元测试文件，skipped）';
  if (tests.skippedCount) return `单元测试 ${tests.passed} 通过 / ${tests.failed} 失败 / ${tests.skippedCount} 未执行`;
  return `单元测试 ${tests.passed} 通过 / ${tests.failed} 失败`;
}

function rememberRegressionTests(ctx, files) {
  ctx.verifiedTests = new Map(files.filter(f => TEST_FILE_PATTERN.test(f.path)).map(f => [f.path, f.content]));
}

function locateTestFailure(failure, files) {
  const match = /(tests\/[\w./-]+\.test\.mjs):(\d+):\d+/u.exec(String(failure.stack ?? '').replaceAll('\\', '/'));
  if (!match) return failure;
  const source = files.find(f => f.path === match[1]);
  const line = source?.content.split('\n')[Number(match[2]) - 1]?.trim();
  if (!line || /password|bearer|token|cookie|secret/iu.test(line)) return failure;
  return { ...failure, location: match[1] + ':' + match[2] + ' ' + safeTrace(line).slice(0, 200) };
}

async function runWorkspaceUnitTests(ctx, files) {
  const rawTests = ctx.runTests
    ? await ctx.runTests({ workspace: ctx.workspace, files, signal: ctx.combinedSignal })
    : await runCandidateNodeTests({ workspace: ctx.workspace, files, sandbox: ctx.sandboxReady ? ctx.sandbox : null, signal: ctx.combinedSignal });
  const tests = normalizeTestsResult(rawTests);
  if (tests.ok && tests.passed > 0) rememberRegressionTests(ctx, files);
  if (tests.failures?.length) tests.failures = tests.failures.map(f => locateTestFailure(f, files));
  return tests;
}

export function recordUnitArtifacts(ctx, files) {
  for (const [index, unitTestFile] of files.filter(f => TEST_FILE_PATTERN.test(f.path)).entries()) {
    ctx.tracer?.registerArtifact({
      nodeId: 'coding',
      name: 'unit-tests-r' + ctx.attempt + (index ? '-' + (index + 1) : '') + '.test.mjs',
      title: `编码单元测试样例（第 ${ctx.attempt} 轮 · ${unitTestFile.path}）`,
      stageId: 'export',
      kind: 'code',
      content: unitTestFile.content,
    });
  }
}

function recordSelfCheckTelemetry(ctx, files, report) {
  const { ok, syntax, tests, smoke } = report;
  recordUnitArtifacts(ctx, files);
  ctx.tracer?.log(
    'coding',
    ok ? 'success' : 'warn',
    'self_check',
    `自检${ok ? '通过' : '未通过'}：语法检查 ${syntax.checked} 文件（${syntax.errors.length} 错），${formatUnitTestSummary(tests)}，运行时冒烟 HTTP ${smoke.status ?? '—'}。`,
    !ok ? JSON.stringify({ error: report.error, syntaxErrors: syntax.errors, testFailures: tests.failures, smokeError: smoke.error, browserSmoke: smoke.browserSmoke?.error }, null, 2) : null,
  );
  ctx.onProgress({
    phase: 'self_check',
    ok,
    syntaxOk: syntax.ok,
    testsOk: tests.ok,
    testsSkipped: tests.skipped,
    testsStatus: tests.status,
    testsPassed: tests.passed,
    testsFailed: tests.failed,
    smokeStatus: smoke.status,
  });
}

function unchangedImplementation(ctx, files) {
  if (ctx.attempt < 2 || !ctx.initialFiles?.length) return null;
  const blockers = ctx.feedback?.blockingIssues?.filter(issue => issue.category === 'code_defect'
    && issue.severity !== 'advisory' && /(?:^|\s)(?:src|public)\//u.test(issue.target ?? ''));
  if (!blockers?.length) return null;
  const source = file => /^(?:src|public)\//u.test(file.path);
  if (computeSourceHash(ctx.initialFiles.filter(source), ctx.filePolicy) !== computeSourceHash(files.filter(source), ctx.filePolicy)) return null;
  const description = blockers.map(issue => issue.target + ' ' + (issue.title || issue.key)).join(' | ').slice(0, 450);
  return 'Implementation unchanged since the blocking review: ' + description
    + '. Read the cited code and address the defect before finishing. Passing existing checks alone is insufficient.';
}

function checkIntegratedRevision(ctx, files, { syntax, tests, smoke }) {
  const missingTests = ctx.requireUnitTests && syntax.ok && (tests.skipped || (tests.ok && !tests.passed));
  const issue = unchangedImplementation(ctx, files) ?? (missingTests
    ? 'Delivery needs real unit tests. Add tests/<name>.test.mjs using node:test and node:assert/strict, exercise the application and rerun checks.'
    : null);
  const ok = Boolean(syntax.ok && (tests.ok || tests.skipped) && smoke.ok && !issue);
  return { ok, issue };
}

/**
 * Run full workspace self-check (syntax, unit tests, runtime/browser smoke) and record truthful metrics.
 * @param {Object} ctx
 */
function canRunReworkHttpVerification(ctx) {
  return Boolean(
    ctx.previousHttpTestCode
    && ctx.failedHttpNames?.length
    && !ctx.filePolicy
    && (ctx.attempt > 1 || ctx.frozenRepair),
  );
}

function replayDisputed(ctx, http) {
  const feedback = ctx.draftFeedback ?? ctx.feedback;
  const concerns = feedback?.reviewGaps ?? feedback?.previousReview?.reviewGaps ?? [];
  return http?.failed > 0 && http.failed === http.failures?.length
    && http.failures.every(f => concerns.some(issue => identifiesHttpCase(issue, f.name, http.cases)));
}

function replayDecision(ctx, http) {
  const sig = http.failures.map(f => [f.name, String(f.message || '').slice(0, 60)].join(':')).sort().join('|');
  ctx.httpReplayStreak = sig && sig === ctx.lastHttpReplaySig ? (ctx.httpReplayStreak ?? 0) + 1 : 1;
  ctx.lastHttpReplaySig = sig;
  if (replayDisputed(ctx, http)) return { advisoryOnly: true, hint: '，独立审查曾标记对应断言有误，保留失败并交给独立验收重新裁决' };
  if (ctx.httpReplayStreak >= 2) return { advisoryOnly: true, hint: '，已连续 2 次一致失败，允许交卷交由独立审查判定是否为测试脚本问题' };
  return { advisoryOnly: false, hint: '，需先修复后再交卷' };
}

export function summarizeHttpReplayOutcome(ctx, http) {
  const { passed = 0, failures: all = [], failed = all.length } = http ?? {};
  const failures = all.slice(0, 6).map(f => ({
    name: f.name,
    message: String(f.message || '').slice(0, 320),
  }));
  if (http?.ok && !failed && !failures.length && passed > 0) {
    ctx.httpReplayStreak = 0;
    ctx.lastHttpReplaySig = null;
    ctx.tracer?.log('coding', 'success', 'rework_http_replay', `返工复验：独立 HTTP 接口测试已全部通过（${passed}/${passed}）。`);
    return { ok: true, passed, failed: 0, failures: [], advisoryOnly: false };
  }
  const { advisoryOnly, hint } = replayDecision(ctx, { ...http, failures: all });
  ctx.tracer?.log('coding', 'warn', 'rework_http_replay', `返工复验：独立 HTTP 仍有 ${failed} 项失败（${passed} 通过）${hint}。`);
  return { ok: false, passed, failed, failures, advisoryOnly };
}

function recordPreflight(ctx, suite, sourceHash) {
  if (suite.sourceHash !== sourceHash || !suite.sourceUnchanged || !suite.terminationConfirmed) {
    throw new Error('HTTP preflight integrity or shutdown check failed.');
  }
  const report = summarizeHttpReplayOutcome(ctx, suite.http);
  if (report.ok && suite.allPassed) {
    ctx.httpPreflight = { script: ctx.previousHttpTestCode, sourceHash, report };
  }
  return report;
}

// This is a preflight inside one coder session. Never persist or reuse the
// result in independent acceptance, review, or archive verification.
export async function runReworkHttpVerification(ctx, sourceHash, runSuite = runAcceptanceSuiteOnWorkspace) {
  if (!canRunReworkHttpVerification(ctx)) return null;
  ctx.combinedSignal?.throwIfAborted();
  const cached = ctx.httpPreflight;
  if (cached && cached.sourceHash === sourceHash && cached.script === ctx.previousHttpTestCode) {
    ctx.tracer?.log('coding', 'info', 'rework_http_reuse', '本轮源码与接口脚本均未变化，复用已通过的预检。冻结后仍完整验收。');
    return { ...cached.report, reused: true };
  }
  ctx.httpPreflight = null;
  try {
    // Use the same per-case window as acceptance. The parent signal still
    // bounds the whole run, including repeated SQLite resets.
    const suite = await runSuite({
      workspace: ctx.workspace,
      httpTestCode: ctx.previousHttpTestCode,
      browserTestCode: null,
      executable: ctx.executable,
      startRuntime: ctx.startRuntime,
      runBrowser: false,
      signal: ctx.combinedSignal,
    });
    ctx.combinedSignal?.throwIfAborted();
    return recordPreflight(ctx, suite, sourceHash);
  } catch (cause) {
    ctx.combinedSignal?.throwIfAborted();
    return {
      ok: false,
      advisoryOnly: true,
      skipped: true,
      note: scrubHostPaths(cause?.message ?? 'http replay unavailable', ctx.workspace),
    };
  }
}

async function applyReworkHttpGate(ctx, integrated, sourceHash) {
  if (!integrated.ok) return { ...integrated, httpAcceptanceCheck: null };
  const check = await runReworkHttpVerification(ctx, sourceHash);
  if (!check || check.ok || check.advisoryOnly) {
    return { ...integrated, httpAcceptanceCheck: check };
  }
  const summary = check.failures.map(f => `${f.name}: ${f.message.slice(0, 120)}`).join(' | ');
  return {
    ok: false,
    issue: `Prior failing HTTP acceptance check(s) still fail (${check.passed} passed / ${check.failed} failed): ${summary}. Fix them before calling finish().`,
    httpAcceptanceCheck: check,
  };
}

function buildSelfCheckReport({ ok, sourceHash, syntax, tests, smoke, httpAcceptanceCheck, domIdHints, issue }) {
  const report = { ok, sourceHash, syntax, tests, smoke };
  if (httpAcceptanceCheck) report.httpAcceptanceCheck = httpAcceptanceCheck;
  if (domIdHints.length) report.domIdHints = domIdHints;
  if (issue) report.error = issue;
  return report;
}

// Report problems while the author still owns this increment, and before
// starting candidate code. The independent audit after freeze always runs.
function earlyAudit(ctx, files, syntax, full) {
  if (!ctx.adaptive || !syntax.ok) return null;
  const blockers = staticBlockers(runStaticAudit(files, { stackProfile: ctx.stackProfile }));
  if (!blockers.length) return null;
  const error = blockers.map(f => f.ruleId + ' · ' + f.file + ' L' + f.line + ' · ' + f.message).join('\n');
  const tests = normalizeTestsResult({ skipped: true, reason: '静态检查阻塞，单元测试未执行' });
  const report = { ok: false, syntax, sourceHash: computeSourceHash(files), staticBlockers: blockers, error, tests,
    smoke: { ok: false, started: false, skipped: true, error: 'Static checks blocked launch.' } };
  ctx.tracer?.log('coding', 'warn', 'static_preflight', '开发自检发现静态阻塞，先修复再运行。', error);
  if (full) {
    ctx.lastSelfCheckHash = report.sourceHash;
    ctx.lastSelfCheckPassed = false;
    ctx.selfCheckHistory.push(report);
    recordSelfCheckTelemetry(ctx, files, report);
  } else ctx.lastIncrementalCheck = report;
  return report;
}

async function checkStackWithTelemetry(ctx) {
  const report = await executeMultiStackSelfCheck(ctx);
  const files = await readProjectFiles(ctx.workspace, ctx.filePolicy).catch(() => []);
  if (report.syntax && report.tests && report.smoke) recordSelfCheckTelemetry(ctx, files, report);
  return report;
}

function reportStageUnitFailure(ctx, tests) {
  if (ctx.stageHooks && (!tests.ok || tests.skipped || !tests.passed)) {
    ctx.stageHooks.reportFailure(new Error(tests.failures?.[0]?.message || tests.error || '开发自测没有通过。'));
    ctx.combinedSignal.throwIfAborted();
  }
}

export async function executeSelfCheck(ctx, stage = null) {
  if (isMultiStackSession(ctx)) return checkStackWithTelemetry(ctx);
  const files = await readProjectFiles(ctx.workspace);
  if (!files.some(file => file.path === 'src/app.mjs')) {
    return { ok: false, sourceHash: null, error: 'Missing required entry file src/app.mjs.' };
  }
  try {
    validateWebDeliverySources(files);
    await verifyWebShell({ workspace: ctx.workspace });
  } catch (cause) {
    return { ok: false, sourceHash: null, error: scrubHostPaths(cause?.message ?? 'Workspace validation failed.', ctx.workspace) };
  }
  const sourceHash = computeSourceHash(files);
  const syntax = await runSyntaxCheck(ctx.workspace, files, ctx.combinedSignal);
  const blocked = earlyAudit(ctx, files, syntax, true);
  if (blocked) return blocked;
  let tests = normalizeTestsResult({ ok: false, skipped: true, status: 'skipped', passed: 0, failed: 0, failures: [], terminationConfirmed: true });
  if (!syntax.ok) tests.reason = '单元测试未执行（语法错误）';
  let smoke = { ok: false, started: false, status: null, error: 'Skipped due to syntax error.', terminationConfirmed: true };
  if (syntax.ok) {
    tests = await runWorkspaceUnitTests(ctx, files);
    reportStageUnitFailure(ctx, tests);
    smoke = await runRuntimeSmoke({
      workspace: ctx.workspace,
      executable: ctx.executable,
      startRuntime: ctx.startRuntime,
      browserSmoke: ctx.browserSmoke,
      signal: ctx.combinedSignal,
    });
  }
  const impact = earlierTaskImpact(ctx, stage, files);
  const regression = ownerRegressionGap(impact, tests, files);
  const integrated = regression ? { ok: false, issue: regression } : checkIntegratedRevision(ctx, files, { syntax, tests, smoke });
  const { ok, issue, httpAcceptanceCheck } = await applyReworkHttpGate(ctx, integrated, sourceHash);
  const domIdHints = missingDomIdHints(files);
  ctx.lastSelfCheckHash = sourceHash;
  ctx.lastSelfCheckPassed = ok;
  const report = buildSelfCheckReport({ ok, sourceHash, syntax, tests, smoke, httpAcceptanceCheck, domIdHints, issue });
  if (impact) report.impact = impact;
  ctx.selfCheckHistory.push(report);
  recordSelfCheckTelemetry(ctx, files, report);
  return report;
}

function isMultiStackSession(ctx) {
  return Boolean(ctx.filePolicy && ctx.stackProfile && !ctx.stackProfile.isLegacyNodeWeb);
}

const IMPORTS_APP_ENTRY = /['"][^'"]*\/app\.mjs['"]/u;

export function selectIncrementalTestFiles(ctx, files) {
  if (ctx.parallelWorker && Array.isArray(ctx.allowedWritePaths) && ctx.allowedWritePaths.length) {
    const ownedTests = files.filter(f => TEST_FILE_PATTERN.test(f.path) && isPathInWriteScope(f.path, ctx.allowedWritePaths));
    if (!ownedTests.length) return null;
    return files.filter(f => !TEST_FILE_PATTERN.test(f.path) || isPathInWriteScope(f.path, ctx.allowedWritePaths));
  }
  const testFiles = files.filter(f => TEST_FILE_PATTERN.test(f.path));
  if (!testFiles.length) return null;
  if (files.some(f => f.path === 'src/app.mjs')) return files;
  const standalone = new Set(testFiles.filter(f => !IMPORTS_APP_ENTRY.test(f.content)).map(f => f.path));
  if (!standalone.size) return null;
  return files.filter(f => !TEST_FILE_PATTERN.test(f.path) || standalone.has(f.path));
}

function scanIncrementalSyntax(ctx, files) {
  const deferredImportPaths = resolveDeferredImportsForWorker(ctx);
  return runSyntaxCheck(ctx.workspace, files, ctx.combinedSignal, deferredImportPaths ? { deferredImportPaths } : {});
}

function resolveDeferredImportsForWorker(ctx) {
  if (!ctx.parallelWorker) return null;
  const owned = new Set((ctx.allowedWritePaths ?? []).map(p => String(p).toLowerCase()));
  const planned = (ctx.taskPlan?.tasks ?? []).flatMap(t => t.writePaths ?? []);
  return planned.filter(p => !owned.has(String(p).toLowerCase()));
}

/**
 * Run lightweight incremental layer check without falsely marking skipped tests as passed.
 * @param {Object} ctx
 */
export async function executeIncrementalLayerCheck(ctx, stage = null) {
  if (isMultiStackSession(ctx)) {
    const report = await executeMultiStackSelfCheck(ctx);
    ctx.lastIncrementalCheck = report;
    return report;
  }
  const files = await readProjectFiles(ctx.workspace);
  if (!files.length) return { ok: false, error: 'No workspace files written in this layer yet.' };
  try {
    validateProjectFiles(files);
    await verifyWebShell({ workspace: ctx.workspace });
  } catch (cause) {
    return { ok: false, error: scrubHostPaths(cause?.message ?? 'Workspace validation failed.', ctx.workspace) };
  }
  const syntax = await scanIncrementalSyntax(ctx, files);
  const blocked = earlyAudit(ctx, files, syntax, false);
  if (blocked) return blocked;
  let tests = normalizeTestsResult({ ok: false, skipped: true, status: 'skipped', passed: 0, failed: 0, failures: [], terminationConfirmed: true });
  const testScopeFiles = syntax.ok ? selectIncrementalTestFiles(ctx, files) : null;
  if (testScopeFiles) tests = await runWorkspaceUnitTests(ctx, testScopeFiles);
  return recordIncrementalResult(ctx, stage, files, syntax, tests, testScopeFiles);
}

function recordIncrementalResult(ctx, stage, files, syntax, tests, testScopeFiles) {
  const impact = earlierTaskImpact(ctx, stage, files);
  const error = ownerRegressionGap(impact, tests, testScopeFiles);
  const ok = Boolean(syntax.ok && (tests.ok || tests.skipped) && !error);
  const report = { ok, syntax, tests, sourceHash: computeSourceHash(files) };
  if (impact) report.impact = impact;
  if (error) report.error = error;
  ctx.lastIncrementalCheck = report;
  ctx.tracer?.log(
    'coding',
    ok ? 'success' : 'warn',
    'layer_check',
    `分层增量检查${ok ? '通过' : '未通过'}：语法检查 ${syntax.checked} 文件（${syntax.errors.length} 错），${formatUnitTestSummary(tests)}。`,
    ok ? null : JSON.stringify({ syntaxErrors: syntax.errors, testFailures: tests.failures, error }, null, 2),
  );
  return report;
}

function recordTurnTrace(ctx, response, requestMessages, layerContext) {
  ctx.tracer?.recordPrompt('coding', {
    role: 'coding',
    purpose: layerContext
      ? `coding_attempt_${ctx.attempt}_layer_${layerContext.layer}_turn_${ctx.turns}`
      : `coding_attempt_${ctx.attempt}_turn_${ctx.turns}`,
    model: response.receipt?.model,
    messages: requestMessages,
    responsePreview: response.toolCalls.length
      ? `工具调用：${response.toolCalls.map(c => `${c.name}(${c.arguments?.path || ''})`).join(', ')}`
      : response.content,
    durationMs: response.receipt?.durationMs,
    inputTokens: response.receipt?.inputTokens,
    outputTokens: response.receipt?.outputTokens,
  });
}

async function finalizeStageAtBudget(ctx, stageState) {
  const curFiles = await readProjectFiles(ctx.workspace, ctx.filePolicy);
  if (!ctx.filePolicy && !curFiles.some(file => file.path === 'src/app.mjs')) return;
  if (!curFiles.length) return;
  const curHash = computeSourceHash(curFiles, ctx.filePolicy);
  if (!ctx.lastSelfCheckPassed || ctx.lastSelfCheckHash !== curHash) {
    await ctx.executeSelfCheck(stageState);
  }
  if (!ctx.pendingProbeError && ctx.lastSelfCheckPassed && ctx.lastSelfCheckHash === curHash) {
    stageState.finished = true;
    stageState.finishSummary = 'Completed at turn limit with passing platform self-check.';
  }
}

const AUDITED_TOOLS = new Set(['write_file', 'edit_file', 'delete_file', 'probe_browser', 'finish']);

function formatAuditedToolMessage(turn, call, output) {
  const args = call.arguments ?? {};
  const target = args.path || args.viewport || '';
  const targetPart = target ? ` (${target})` : '';
  const outcome = output?.ok ? '成功' : `失败：${output?.error || 'error'}`;
  return `Turn ${turn} · ${call.name}${targetPart} → ${outcome}`;
}

function logAuditedToolCall(ctx, call, output) {
  if (!AUDITED_TOOLS.has(call.name) || !ctx.tracer) return;
  const detail = call.name === 'probe_browser' ? JSON.stringify({
    steps: output?.steps, error: output?.error,
  }, null, 2) : null;
  ctx.tracer.log(
    'coding',
    output?.ok ? 'info' : 'warn',
    `tool:${call.name}`,
    formatAuditedToolMessage(ctx.turns, call, output),
    detail,
  );
}

function trackWrite(stage, call, result) {
  if (result.ranCheck || (result.mutated && call.name !== 'write_file')) {
    stage.recentWrites.length = 0;
  } else if (call.name === 'write_file' && result.output?.ok && result.output.path) {
    stage.recentWrites.push(result.output.path);
    if (stage.recentWrites.length > 9) stage.recentWrites.shift();
  }
}

function nudgeRepeatedWrites(ctx, stage, messages) {
  if (stage.finished) return;
  for (const width of [1, 2, 3]) {
    const window = stage.recentWrites.slice(-3 * width);
    if (window.length < 3 * width || !window.every((path, i) => path === window[i % width])) continue;
    const paths = window.slice(0, width).join(', ');
    ctx.tracer?.log('coding', 'warn', 'repeated_writes', '连续三轮重复写入，已提示优先自检。', paths);
    messages.push({ role: 'user', content: 'Repeated file writes without verification: ' + paths +
      '. Stop rewriting these files. Add missing tests if in scope, then run_self_check now. Use edit_file for specific failures.' });
    stage.recentWrites.length = 0;
    return;
  }
}

async function recordStageToolResult(ctx, call, output, mutated) {
  if (ctx.stageHooks && !output?.ok) ctx.stageHooks.reportFailure(new Error(
    output?.selfCheck?.error || output?.layerCheck?.error || output?.error || call.name + ' 未通过'));
  if (ctx.stageHooks && mutated) {
    ctx.combinedSignal.throwIfAborted();
    await ctx.stageHooks.saveDraft({ files: await readProjectFiles(ctx.workspace, ctx.filePolicy), summary: call.name });
  }
}

const DOC_ONLY_FILE_RE = /^(?:README\.md|docs\/.*|.*\.md)$/iu;

function recordTurnMutation(call, output, mutatedPaths) {
  const changedPath = output?.path || call.arguments?.path || '';
  if (changedPath) mutatedPaths.push(changedPath);
  return !changedPath || !DOC_ONLY_FILE_RE.test(changedPath);
}

async function executeTurnToolCalls(ctx, response, stageState, messages) {
  let mutatedInTurn = false;
  let codeMutatedInTurn = false;
  let ranCheckInTurn = false;
  let readInTurn = false;
  const mutatedPaths = [];
  stageState.batchFailed = false;
  for (const call of response.toolCalls) {
    ctx.combinedSignal.throwIfAborted();
    const result = await dispatchCoderToolCall(ctx, call, response, stageState);
    if (!result.output?.ok) stageState.batchFailed = true;
    trackWrite(stageState, call, result);
    const { output, mutated, ranCheck, read } = result;
    mutatedInTurn ||= mutated;
    if (mutated && recordTurnMutation(call, output, mutatedPaths)) codeMutatedInTurn = true;
    ranCheckInTurn ||= ranCheck;
    readInTurn ||= read;
    ctx.toolLog.push({ turn: ctx.turns, tool: call.name, ok: Boolean(output?.ok) });
    logAuditedToolCall(ctx, call, output);
    await recordStageToolResult(ctx, call, output, mutated);
    messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(output) });
    if (stageState.finished) break;
  }
  nudgeRepeatedWrites(ctx, stageState, messages);
  return { mutatedInTurn, codeMutatedInTurn, ranCheckInTurn, readInTurn, mutatedPaths };
}

function updateChurnCounters(state, paths) {
  for (const p of paths) state.fileWriteCounts.set(p, (state.fileWriteCounts.get(p) ?? 0) + 1);
  state.writesSinceLastCheck = (state.writesSinceLastCheck ?? 0) + paths.length;
  if (state.writesSinceLastCheck > 0) state.turnsSinceLastCheck = (state.turnsSinceLastCheck ?? 0) + 1;
}

function maybeWarnChurn(state, messages) {
  const warmFile = [...state.fileWriteCounts.entries()].find(([, count]) => count === 3);
  const longGap = (state.writesSinceLastCheck ?? 0) >= 3 && state.turnsSinceLastCheck === 8;
  if (!warmFile && !longGap) return;
  const why = warmFile ? `${warmFile[0]} has been rewritten 3 times without checking` : '8 turns since repeated edits with no self-check';
  messages.push({ role: 'user', content: `Progress check warning (${why}): stop rewriting docs/tests and run run_self_check now to verify actual behavior.` });
}

function trackUnverifiedChurn(ctx, stageState, turnActivity, state, messages) {
  if (stageState.finished || !ctx.stageHooks) return null;
  state.fileWriteCounts ??= new Map();
  if (turnActivity.ranCheckInTurn) {
    state.turnsSinceLastCheck = 0;
    state.writesSinceLastCheck = 0;
    state.fileWriteCounts.clear();
    return null;
  }
  updateChurnCounters(state, turnActivity.mutatedPaths ?? []);
  const hotFile = [...state.fileWriteCounts.entries()].find(([, count]) => count >= 4);
  if (hotFile) {
    state.stall = 'unverified_churn';
    return `Coding agent repeatedly rewrote ${hotFile[0]} (${hotFile[1]} times) without running run_self_check.`;
  }
  if ((state.writesSinceLastCheck ?? 0) >= 4 && (state.turnsSinceLastCheck ?? 0) >= 12) {
    state.stall = 'unverified_churn';
    return `Coding agent spent ${state.turnsSinceLastCheck} turns (${state.writesSinceLastCheck} writes) without running run_self_check.`;
  }
  maybeWarnChurn(state, messages);
  return null;
}

export function canCompleteOnVerifiedHash(ctx, stageState, curHash) {
  if (ctx.pendingProbeError || stageState.before || !curHash) return false;
  if (stageState.requireFullSelfCheck) {
    return Boolean(ctx.lastSelfCheckPassed && curHash === ctx.lastSelfCheckHash);
  }
  const inc = ctx.lastIncrementalCheck;
  return Boolean(stageState.writtenFiles?.length > 0 && inc?.ok && curHash === inc.sourceHash);
}

async function checkNoProgressStall(ctx, stageState, turnActivity, state) {
  if (turnActivity.codeMutatedInTurn || turnActivity.ranCheckInTurn || stageState.finished) {
    state.noProgressTurns = 0;
    state.idleTurns = 0;
    return null;
  }
  state.noProgressTurns += 1;
  state.idleTurns = (turnActivity.readInTurn || turnActivity.mutatedInTurn) ? 0 : (state.idleTurns ?? 0) + 1;
  if (state.noProgressTurns < 12 && state.idleTurns < 3) return null;
  const curFiles = await readProjectFiles(ctx.workspace, ctx.filePolicy).catch(() => []);
  const curHash = curFiles.length ? computeSourceHash(curFiles, ctx.filePolicy) : null;
  if (canCompleteOnVerifiedHash(ctx, stageState, curHash)) {
    stageState.finished = true;
    stageState.finishSummary = 'Completed with passing platform self-check after inspection turns.';
    return null;
  }
  return `Coding agent made no code or check progress across ${state.noProgressTurns} consecutive turns.`;
}

function taskPrompt(ctx, existingFiles, layerContext, includeSource, nativeAgent = false) {
  return buildCoderUserPrompt({
    requirements: ctx.requirements, retryNote: ctx.retryNote,
    focused: !nativeAgent && (!ctx.stackProfile || ctx.stackProfile.isLegacyNodeWeb),
    spec: ctx.spec, requirementCoverage: ctx.requirementCoverage ?? null,
    requirementsBaseline: ctx.requirementsBaseline, taskPlan: ctx.taskPlan,
    testPlan: ctx.testPlan, layerContext, existingFiles, includeSource, nativeAgent,
    crossModuleContract: ctx.crossModuleContract,
    feedback: ctx.draftFeedback ?? ctx.feedback,
    postMergeDiagnostics: ctx.postMergeDiagnostics ?? null,
  });
}

function checkRepeatedFailureStall(ctx, stageState) {
  if ((stageState.sameSourceFailCount ?? 0) >= 2) {
    return `Coding agent stalled: identical self-check failure repeated ${stageState.sameSourceFailCount} times without code change (${stageState.lastFailSig?.slice(0, 300)}).`;
  }
  if ((stageState.ineffectiveEditCount ?? 0) >= 3) {
    return `Coding agent stalled: code edits did not resolve recurring failure across ${stageState.ineffectiveEditCount} checks (${stageState.lastErrorKey?.slice(0, 300)}).`;
  }
  if (stageState.repeatedFailCount >= 3) {
    return `Coding agent stalled: identical self-check failure repeated 3 times (${stageState.lastFailSig?.slice(0, 300)}).`;
  }
  if ((stageState.probeFailCount ?? 0) >= 4) {
    return `Coding agent stalled: probe_browser failed ${stageState.probeFailCount} consecutive times (${ctx.pendingProbeError?.slice(0, 300)}).`;
  }
  if ((stageState.sameProbeStepCount ?? 0) >= 3) {
    return `Coding agent stalled: probe_browser failed at the exact same step ${stageState.sameProbeStepCount} times (${stageState.lastProbeStepSig?.slice(0, 300)}).`;
  }
  return null;
}

function maybeNudgeInspection(messages, turnActivity, state) {
  if (!turnActivity.readInTurn || turnActivity.mutatedInTurn || turnActivity.ranCheckInTurn) return;
  if (state.noProgressTurns === 2) {
    messages.push({ role: 'user', content: 'You are repeatedly inspecting code. Act on the next unresolved deliverable now. For a failed check, use a short, unique edit_file target. Avoid repeated full reads or rerunning an already passing check on the same version.' });
  } else if (state.noProgressTurns === 8) {
    messages.push({ role: 'user', content: 'FINAL WARNING: You have inspected code for 9 consecutive turns without modifying files or running checks. Call write_file, edit_file, run_self_check, or finish on your very next turn or this stage will abort.' });
  }
}

function startStageTurn(ctx, layerContext, state) {
  ctx.combinedSignal.throwIfAborted();
  ctx.turns += 1;
  state.stageTurns += 1;
  ctx.onProgress({
    phase: 'coding_turn', turn: ctx.turns, maxTurns: ctx.maxTurns,
    ...(layerContext ? {
      layer: layerContext.layer, taskId: layerContext.task.id,
      taskTurn: state.stageTurns, maxTaskTurns: state.stageMaxTurns,
    } : {}),
  });
}

function developmentView(ctx, stageState, layerContext) {
  return { full: stageState.requireFullSelfCheck, browser: Boolean(ctx.browserSmoke),
    planned: layerContext?.task?.writePaths, existing: stageState.before, hints: stageState.hints };
}

function handleMissingTool(ctx, messages, state, response) {
  if (ctx.stageHooks && /^ASK_SUPERVISOR\s*[：:]/u.test(response.content?.trim())) {
    ctx.stageQuestion = response.content.trim().replace(/^ASK_SUPERVISOR\s*[：:]\s*/u, '').slice(0, 1000);
    return ctx.stageQuestion || '缺少需要确认的问题。';
  }
  if (response.content) messages.push(buildAssistantMessage(response));
  state.consecutiveNoToolTurns = (state.consecutiveNoToolTurns ?? 0) + 1;
  if (state.consecutiveNoToolTurns >= 2) {
    state.stall = 'no_tool_progress';
    return 'Coding agent stopped calling tools for 2 consecutive turns without finishing.';
  }
  messages.push({ role: 'user', content: 'Please use the provided tools (`read_file`, `write_file`, `edit_file`, `run_self_check`, `finish`) to complete and verify the application.' });
  return null;
}

async function runStageTurn(ctx, messages, stageState, layerContext, state) {
  startStageTurn(ctx, layerContext, state);
  if ((stageState.llmClient ?? ctx.rawLlm)?.nativeAgent) {
    const error = await runNativeStageTurn(ctx, messages, stageState, layerContext, recordTurnTrace, state);
    if (error) return error;
    const repeat = checkRepeatedFailureStall(ctx, stageState);
    if (repeat) state.stall = 'repeated_check_failure';
    return repeat;
  }
  const tools = stageState.requireFullSelfCheck ? CODER_TOOLS : CODER_TOOLS.filter(t => t.function.name !== 'probe_browser');
  const prefix = estimateMessagesTokens(messages.slice(0, 2), tools);
  const budget = Math.min(48000, Math.max(16_000, prefix + 6200));
  const stage = developmentView(ctx, stageState, layerContext);
  const { messages: requestMessages, stats } = coderWindow(messages, tools, { budget, stage });
  const response = await requestCodingTurn(ctx, {
    messages: requestMessages, tools,
    toolChoice: 'auto',
    useConfiguredReasoning: true,
    maxOutputTokens: 16384,
    purpose: stageState.isRescue
      ? `coding_rescue_turn_${ctx.turns}`
      : (layerContext ? `coding_layer_${layerContext.layer}_turn_${ctx.turns}` : `coding_turn_${ctx.turns}`),
    _compacted: stats.removed > 0,
    _contextWindow: stats,
  }, stageState.llmClient, state, messages);
  if (!response) return null;
  recordTurnTrace(ctx, response, requestMessages, layerContext);
  if (!response.toolCalls.length) return handleMissingTool(ctx, messages, state, response);

  messages.push(buildAssistantMessage(response));
  state.consecutiveNoToolTurns = 0;

  const turnActivity = await executeTurnToolCalls(ctx, response, stageState, messages);
  return finishStageTurn(ctx, messages, stageState, state, turnActivity);
}

async function finishStageTurn(ctx, messages, stageState, state, turnActivity) {
  if (turnActivity.mutatedInTurn) state.mutations = (state.mutations ?? 0) + 1;
  // Keep messages[0..1] immutable across turns so provider automatic prompt caching stays warm.
  const repeatStall = checkRepeatedFailureStall(ctx, stageState);
  if (repeatStall) {
    if (turnActivity.ranCheckInTurn && !ctx.pendingProbeError) state.stall = 'repeated_check_failure';
    return repeatStall;
  }
  const supervisionError = await superviseTurn(ctx, messages, stageState, state, turnActivity);
  if (supervisionError) return supervisionError;
  const churnError = trackUnverifiedChurn(ctx, stageState, turnActivity, state, messages);
  if (churnError) return churnError;
  maybeNudgeInspection(messages, turnActivity, state);
  const idle = await checkNoProgressStall(ctx, stageState, turnActivity, state);
  if (idle && state.noProgressTurns >= 12 && (turnActivity.readInTurn || turnActivity.mutatedInTurn)) {
    state.stall = turnActivity.mutatedInTurn ? 'unverified_churn' : 'read_only_loop';
  }
  return idle;
}

function interruptedStage(error, counters, stage, nativeAgent) {
  // Only explicit local loop observations may request a new assignment.
  // Never infer the cause from provider text or from a timeout.
  const allowedNativeScope = nativeAgent && counters.stall === 'native_out_of_scope';
  const stall = (allowedNativeScope || !stage.outOfScopeAttempts) && counters.stall;
  return { ok: false, summary: '', error, ...(stall ? { stall } : {}) };
}

function createStageState(ctx, layerContext, requireFullSelfCheck, existingFiles, { llmClient = null, rescueError = null } = {}) {
  const strictWriteScope = Boolean(layerContext?.strictWriteScope || ctx.strictWriteScope);
  return {
    requireFullSelfCheck,
    llmClient,
    isRescue: Boolean(rescueError),
    taskId: layerContext?.task?.id,
    before: layerContext ? ctx.draftBase ?? new Map(existingFiles.map(f => [f.path, f.content])) : null,
    writePaths: requireFullSelfCheck ? null : (ctx.allowedWritePaths ?? layerContext.task.writePaths),
    strictWriteScope,
    hints: browserHints(ctx.browserMemory, existingFiles),
    allowPriorEdits: Boolean(rescueError && !strictWriteScope),
    finished: false,
    finishSummary: '',
    lastFailSig: null,
    repeatedFailCount: 0,
    sameSourceFailCount: 0,
    lastErrorKey: null,
    ineffectiveEditCount: 0,
    probeFailCount: 0,
    recentWrites: [],
    lastProbeStepSig: null,
    sameProbeStepCount: 0,
  };
}

function initializeBaseline(ctx, existingFiles) {
  if (!ctx.verifiedTests) {
    const baseline = ctx.draftBase && !ctx.frozenRepair
      ? Array.from(ctx.draftBase, ([path, content]) => ({ path, content }))
      : existingFiles;
    if (ctx.frozenRepair || ctx.increments?.commits?.length || ctx.attempt > 1) rememberRegressionTests(ctx, baseline);
  }
}

function resolveStageNeedsAuth(ctx) {
  const scopeProfile = assessScopeProfile({ requirements: ctx.requirements, spec: ctx.spec });
  return scopeProfile.signals?.hasAuthOrRoles !== false && scopeProfile.tier !== 'light';
}

function buildInitialStageMessages(ctx, existingFiles, layerContext, opts) {
  const repairing = Boolean(opts.rescueError || ctx.frozenRepair || ctx.attempt > 1);
  const system = buildCoderSystemPrompt(layerContext, repairing, {
    needsAuth: resolveStageNeedsAuth(ctx), nativeAgent: opts.nativeAgent,
    stackProfile: ctx.stackProfile ?? null,
    parallelWorker: Boolean(layerContext?.parallelWorker || ctx.parallelWorker),
  });
  const userContent = opts.rescueError
    ? buildRescueUserPrompt({
      task: layerContext?.task ?? null,
      error: opts.rescueError,
      failureReport: ctx.lastIncrementalCheck ?? ctx.selfCheckHistory?.at(-1) ?? null,
      probeError: ctx.pendingProbeError ?? null,
      files: existingFiles,
      maxRescueTurns: opts.maxRescueTurns,
      requireFullSelfCheck: opts.requireFullSelfCheck,
    })
    : taskPrompt(ctx, existingFiles, layerContext, !opts.nativeAgent, opts.nativeAgent);
  return [{ role: 'system', content: system }, { role: 'user', content: userContent }];
}

async function resolveUnfinishedStageOutcome(ctx, stageState, layerContext, loopCounters) {
  // A passing check on the previous step is never evidence for a new task.
  if (layerContext) {
    return { ok: false, error: `${layerContext.task.id} did not submit a verified change in ${loopCounters.stageTurns} turns.` };
  }
  if (ctx.pendingProbeError) return { ok: false, error: 'probe_browser: ' + ctx.pendingProbeError };
  await finalizeStageAtBudget(ctx, stageState);
  if (stageState.finished) return { ok: true, summary: stageState.finishSummary, writtenFiles: stageState.writtenFiles, error: null };
  const unchanged = unchangedImplementation(ctx, await readProjectFiles(ctx.workspace, ctx.filePolicy));
  if (unchanged) return { ok: false, summary: '', error: unchanged };
  return { ok: false, summary: '', error: `Coding agent reached turn budget (${ctx.maxTurns}) without a passing self-check.` };
}

/**
 * Execute the bounded multi-turn tool loop for a single coding stage or layer.
 * @param {Object} ctx
 * @param {{ stageMaxTurns: number, requireFullSelfCheck: boolean, layerContext?: Object|null, llmClient?: Object|null, rescueError?: string|null }} stageOptions
 */
export async function runCodingStageLoop(ctx, { stageMaxTurns, requireFullSelfCheck, layerContext = null, llmClient = null, rescueError = null }) {
  const existingFiles = await readProjectFiles(ctx.workspace, ctx.filePolicy);
  if (!rescueError) ctx.lastIncrementalCheck = null;
  initializeBaseline(ctx, existingFiles);
  const nativeAgent = Boolean((llmClient ?? ctx.rawLlm)?.nativeAgent);
  const messages = buildInitialStageMessages(ctx, existingFiles, layerContext, { rescueError, maxRescueTurns: stageMaxTurns, requireFullSelfCheck, nativeAgent });
  const stageState = createStageState(ctx, layerContext, requireFullSelfCheck, existingFiles, { llmClient, rescueError });
  const loopCounters = { noProgressTurns: 0, stageTurns: 0, stageMaxTurns };

  while (loopCounters.stageTurns < stageMaxTurns && ctx.turns < ctx.maxTurns && !stageState.finished) {
    if (ctx.isPauseRequested?.()) {
      return { ok: false, paused: true, summary: '', error: null };
    }
    const abortError = await runStageTurn(ctx, messages, stageState, layerContext, loopCounters);
    if (abortError) return interruptedStage(abortError, loopCounters, stageState, nativeAgent);
  }
  if (!stageState.finished) return resolveUnfinishedStageOutcome(ctx, stageState, layerContext, loopCounters);
  return { ok: true, summary: stageState.finishSummary, writtenFiles: stageState.writtenFiles, error: null };
}
