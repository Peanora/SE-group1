import { createHash } from 'node:crypto';
import { readProjectFiles, validateProjectFiles } from '../../runtime/project-files.mjs';
import { resolveProjectProfile } from '../../runtime/project-profile.mjs';
import { validateWebDeliverySources, verifyWebShell } from '../../runtime/web-delivery.mjs';
import { CODER_TOOLS, buildCoderSystemPrompt, buildCoderUserPrompt } from '../prompts/coder.mjs';
import { buildCodingChecklistPrompt } from '../review/self-check.mjs';
import { compactCoderMessages, computeSourceHash, scrubHostPaths, TEST_FILE_PATTERN } from './workspace.mjs';
import { buildRepoMap } from './repo-map.mjs';
import { inspectSliceTests, runCandidateNodeTests, runRuntimeSmoke, runSyntaxCheck } from './self-check.mjs';
import { dispatchCoderToolCall } from './tool-handlers.mjs';
import { isActiveWritePath, issueSourceRefs } from './source-refs.mjs';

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
  if (tests.skipped) return '单元测试 跳过（无单元测试文件，skipped）';
  return `单元测试 ${tests.passed} 通过 / ${tests.failed} 失败`;
}

async function runWorkspaceUnitTests(ctx, files) {
  const rawTests = ctx.runTests
    ? await ctx.runTests({ workspace: ctx.workspace, files, signal: ctx.combinedSignal })
    : await runCandidateNodeTests({
      workspace: ctx.workspace, files, sandbox: ctx.sandboxReady ? ctx.sandbox : null,
      signal: ctx.combinedSignal, stopOnFirstFailure: ctx.stopOnFirstFailure,
    });
  return normalizeTestsResult(rawTests);
}

function recordSelfCheckTelemetry(ctx, files, report) {
  const { ok, syntax, tests, smoke } = report;
  const unitTestFile = files.find(file => /^tests\/.+\.test\.mjs$/u.test(file.path));
  if (unitTestFile) {
    ctx.tracer?.registerArtifact({
      nodeId: 'coding',
      name: `unit-tests-r${ctx.attempt}${ctx.recoveryIndex ? '-recovery-' + ctx.recoveryIndex : ''}.test.mjs`,
      title: `编码单元测试样例（第 ${ctx.attempt} 轮 · ${unitTestFile.path}）`,
      stageId: 'export',
      kind: 'code',
      content: unitTestFile.content,
    });
  }
  ctx.tracer?.log(
    'coding',
    ok ? 'success' : 'warn',
    'self_check',
    `自检${ok ? '通过' : '未通过'}：语法检查 ${syntax.checked} 文件（${syntax.errors.length} 错），${formatUnitTestSummary(tests)}，运行时冒烟 HTTP ${smoke.status ?? '—'}。`,
    !ok ? JSON.stringify({ syntaxErrors: syntax.errors, testFailures: tests.failures, smokeError: smoke.error, browserSmoke: smoke.browserSmoke?.error }, null, 2) : null,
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

/**
 * Run full workspace self-check (syntax, unit tests, runtime/browser smoke) and record truthful metrics.
 * @param {Object} ctx
 */
export async function executeSelfCheck(ctx) {
  const profile = resolveProjectProfile(ctx.projectProfile);
  const entryFile = profile.entryFile || 'src/app.mjs';
  const files = await readProjectFiles(ctx.workspace, { profile });
  if (!files.some(file => file.path === entryFile)) {
    return { ok: false, sourceHash: null, error: `Missing required entry file ${entryFile}.` };
  }
  try {
    validateWebDeliverySources(files, { profile });
    await verifyWebShell({ workspace: ctx.workspace });
  } catch (cause) {
    return { ok: false, sourceHash: null, error: scrubHostPaths(cause?.message ?? 'Workspace validation failed.', ctx.workspace) };
  }
  const sourceHash = computeSourceHash(files, { profile });
  const syntax = await runSyntaxCheck(ctx.workspace, files, ctx.combinedSignal);
  let tests = normalizeTestsResult({ ok: false, skipped: true, status: 'skipped', passed: 0, failed: 0, failures: [], terminationConfirmed: true });
  let smoke = { ok: false, started: false, status: null, error: 'Skipped due to syntax error.', terminationConfirmed: true };
  if (syntax.ok) {
    tests = await runWorkspaceUnitTests(ctx, files);
    smoke = ctx.stopOnFirstFailure && !tests.ok && !tests.skipped
      ? { ok: false, started: false, error: 'Skipped after unit test failure.', terminationConfirmed: true }
      : await runRuntimeSmoke({
        workspace: ctx.workspace,
        executable: ctx.executable,
        startRuntime: ctx.startRuntime,
        browserSmoke: ctx.browserSmoke,
        signal: ctx.combinedSignal,
      });
  }
  const ok = Boolean(syntax.ok && (tests.ok || tests.skipped) && smoke.ok);
  ctx.lastSelfCheckHash = sourceHash;
  ctx.lastSelfCheckPassed = ok;
  const report = { ok, sourceHash, syntax, tests, smoke };
  ctx.selfCheckHistory.push(report);
  recordSelfCheckTelemetry(ctx, files, report);
  return report;
}

/**
 * Run lightweight incremental layer check without falsely marking skipped tests as passed.
 * @param {Object} ctx
 */
export async function executeIncrementalLayerCheck(ctx) {
  const profile = resolveProjectProfile(ctx.projectProfile);
  const entryFile = profile.entryFile || 'src/app.mjs';
  const files = await readProjectFiles(ctx.workspace, { profile });
  if (!files.length) return { ok: false, error: 'No workspace files written in this layer yet.' };
  try {
    validateProjectFiles(files, { profile });
    await verifyWebShell({ workspace: ctx.workspace });
  } catch (cause) {
    return { ok: false, error: scrubHostPaths(cause?.message ?? 'Workspace validation failed.', ctx.workspace) };
  }
  const syntax = await runSyntaxCheck(ctx.workspace, files, ctx.combinedSignal);
  let tests = normalizeTestsResult({ ok: false, skipped: true, status: 'skipped', passed: 0, failed: 0, failures: [], terminationConfirmed: true });
  const hasUnitTests = files.some(f => /^tests\/.+\.test\.mjs$/u.test(f.path));
  if (syntax.ok && hasUnitTests && files.some(f => f.path === entryFile)) {
    tests = await runWorkspaceUnitTests(ctx, files);
  }
  const ok = Boolean(syntax.ok && (tests.ok || tests.skipped));
  ctx.tracer?.log(
    'coding',
    ok ? 'success' : 'warn',
    'layer_check',
    `分层增量检查${ok ? '通过' : '未通过'}：语法检查 ${syntax.checked} 文件（${syntax.errors.length} 错），${formatUnitTestSummary(tests)}。`,
  );
  return { ok, syntax, tests };
}

async function collectSliceCheckInputs(ctx) {
  const { task, final, priorTestInventory } = ctx.activeSlice;
  const files = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile });
  validateWebDeliverySources(files, { profile: ctx.projectProfile });
  const missing = task.writePaths.filter(target => !files.some(file => file.path === target && file.content.trim()));
  if (missing.length) throw new Error('Missing slice files: ' + missing.join(', '));
  const { hash: shellHash } = await verifyWebShell({ workspace: ctx.workspace });
  await ctx.verifySliceScope();
  const sourceHash = computeSourceHash(files, { profile: ctx.projectProfile });
  const paths = [...Object.keys(priorTestInventory), task.ownedTestPath,
    ...(final ? files.filter(file => TEST_FILE_PATTERN.test(file.path)).map(file => file.path) : [])];
  const requiredPaths = [...new Set(paths.filter(Boolean))].sort();
  const testInventoryHash = createHash('sha256').update(JSON.stringify({ priorTestInventory, requiredPaths })).digest('hex');
  return { files, sourceHash, shellHash, requiredPaths, testInventoryHash };
}

export async function executeSliceCheck(ctx) {
  try {
    const input = await collectSliceCheckInputs(ctx);
    return await checkBoundSlice(ctx, input);
  } catch (cause) {
    ctx.combinedSignal.throwIfAborted();
    return { ok: false, error: scrubHostPaths(cause.message, ctx.workspace) };
  }
}

async function runSliceSmoke(ctx, ready) {
  const { integration, probeBrowser } = ctx.activeSlice;
  if (!integration || !ready) return { ok: !integration, status: null };
  return runRuntimeSmoke({
    workspace: ctx.workspace, executable: ctx.executable, startRuntime: ctx.startRuntime,
    browserSmoke: ctx.browserSmoke && probeBrowser, signal: ctx.combinedSignal,
  });
}

async function checkBoundSlice(ctx, input) {
  const { files, sourceHash, shellHash, requiredPaths, testInventoryHash } = input;
  const { priorTestInventory } = ctx.activeSlice;
  const key = JSON.stringify([sourceHash, shellHash, testInventoryHash]);
  if (ctx.activeSlice.pass?.key === key) return ctx.activeSlice.pass.report;
  const syntax = await runSyntaxCheck(ctx.workspace, files, ctx.combinedSignal);
  const before = inspectSliceTests({ files, requiredPaths, priorTestInventory });
  const tests = await runSliceUnitTests(ctx, { files, requiredPaths, syntax, failures: before.failures });
  const { inventory, failures } = inspectSliceTests({ files, tests: tests.byFile || !tests.skipped ? tests : null, requiredPaths, priorTestInventory });
  tests.failures.push(...failures);
  const testsOk = !tests.failures.length && (tests.ok || (tests.skipped && !requiredPaths.length));
  const smoke = await runSliceSmoke(ctx, syntax.ok && testsOk);
  const after = await collectSliceCheckInputs(ctx);
  if (after.sourceHash !== sourceHash || after.shellHash !== shellHash) throw new Error('Candidate changed during slice self-check.');
  const ok = syntax.ok && testsOk && smoke.ok;
  const report = { ok, sourceHash, shellHash, testInventoryHash, syntax, tests, smoke, testInventory: inventory };
  if (ok) ctx.activeSlice.pass = { key, report };
  ctx.selfCheckHistory.push(report);
  recordSelfCheckTelemetry(ctx, files, report);
  return report;
}

async function runSliceUnitTests(ctx, { files, requiredPaths, syntax, failures }) {
  if (!syntax.ok || failures.length) return normalizeTestsResult({ skipped: true });
  return normalizeTestsResult(await runCandidateNodeTests({
    workspace: ctx.workspace,
    files: files.filter(file => requiredPaths.includes(file.path)),
    stopOnFirstFailure: ctx.stopOnFirstFailure,
    sandbox: ctx.sandboxReady ? ctx.sandbox : null,
    signal: ctx.combinedSignal,
  }));
}

function recordTurnTrace(ctx, response, requestMessages, layerContext, stageTurns) {
  if (stageTurns !== 1 && !response.toolCalls.some(c => c.name === 'finish')) return;
  ctx.tracer?.recordPrompt('coding', {
    role: ctx.activeSlice?.repair ? 'repair' : 'coding',
    purpose: ctx.activeSlice?.repair ? `repair_slice_${ctx.activeSlice.task.id}_turn_${stageTurns}` : layerContext
      ? `coding_attempt_${ctx.attempt}_layer_${layerContext.layer}_turn_${ctx.turns}`
      : `coding_attempt_${ctx.attempt}_turn_${ctx.turns}`,
    model: response.receipt?.model,
    messages: requestMessages.slice(0, 2),
    responsePreview: response.toolCalls.length
      ? `工具调用：${response.toolCalls.map(c => `${c.name}(${c.arguments?.path || ''})`).join(', ')}`
      : response.content,
    durationMs: response.receipt?.durationMs,
    inputTokens: response.receipt?.inputTokens,
    outputTokens: response.receipt?.outputTokens,
  });
}

async function finalizeStageAtBudget(ctx, stageState) {
  // A vertical slice can finish only through the same checklist, scope and check gate as finish.
  if (ctx.activeSlice) return;
  const profile = resolveProjectProfile(ctx.projectProfile);
  const entryFile = profile.entryFile || 'src/app.mjs';
  const curFiles = await readProjectFiles(ctx.workspace, { profile });
  if (!stageState.requireFullSelfCheck) {
    const check = await ctx.executeIncrementalLayerCheck();
    if (check.ok) {
      stageState.finished = true;
      stageState.finishSummary = 'Completed incremental layer at budget boundary.';
    }
    return;
  }
  if (!curFiles.some(file => file.path === entryFile)) return;
  const curHash = computeSourceHash(curFiles, { profile });
  if (!ctx.lastSelfCheckPassed || ctx.lastSelfCheckHash !== curHash) {
    await ctx.executeSelfCheck();
  }
  if (ctx.lastSelfCheckPassed && ctx.lastSelfCheckHash === curHash) {
    stageState.finished = true;
    stageState.finishSummary = 'Completed at turn limit with passing platform self-check.';
  }
}

const AUDITED_TOOLS = new Set(['write_file', 'edit_file', 'patch_file', 'delete_file', 'probe_browser', 'finish']);

function buildAssistantMessage(response) {
  return {
    role: 'assistant',
    content: response.content || null,
    ...(response.extraContent ? { extra_content: response.extraContent } : {}),
    ...(response.toolCalls.length
      ? {
        tool_calls: response.toolCalls.map(call => ({
          id: call.id,
          type: 'function',
          ...(call.extraContent ? { extra_content: call.extraContent } : {}),
          function: { name: call.name, arguments: call.argumentsText || '{}' },
        })),
      }
      : {}),
  };
}

function formatAuditedToolMessage(turn, call, output) {
  const args = call.arguments ?? {};
  const target = args.path || args.viewport || '';
  const targetPart = target ? ` (${target})` : '';
  const outcome = output?.ok ? '成功' : `失败：${output?.error || 'error'}`;
  return `Turn ${turn} · ${call.name}${targetPart} → ${outcome}`;
}

function logAuditedToolCall(ctx, call, output) {
  if (!AUDITED_TOOLS.has(call.name) || !ctx.tracer) return;
  const detail = call.name === 'probe_browser' ? JSON.stringify(output?.steps || output?.error, null, 2) : null;
  ctx.tracer.log(
    'coding',
    output?.ok ? 'info' : 'warn',
    `tool:${call.name}`,
    formatAuditedToolMessage(ctx.turns, call, output),
    detail,
  );
}

function stopFailedTool(ctx, call, output) {
  if (!ctx.stopOnFirstFailure || output?.ok) return;
  const detail = output?.error || JSON.stringify(output ?? {}).slice(0, 800);
  throw new Error((ctx.activeSlice?.task.id ?? 'Coding') + ' ' + call.name + ' failed: ' + detail);
}

async function executeTurnToolCalls(ctx, response, stageState, messages) {
  const activity = { progressed: false, readOnly: true, rejectedWrite: null };
  for (const call of response.toolCalls) {
    ctx.combinedSignal.throwIfAborted();
    const { output, mutated, ranCheck, read, rejectedWrite } = await dispatchCoderToolCall(ctx, call, response, stageState);
    activity.progressed ||= mutated || ranCheck;
    activity.readOnly &&= read;
    if (rejectedWrite) {
      activity.rejectedWrite = { tool: call.name, path: call.arguments?.path ?? '(path unavailable)', error: output.error };
    }
    ctx.toolLog.push({
      turn: ctx.turns, tool: call.name, ok: Boolean(output?.ok),
      ...(rejectedWrite && { rejectedWrite: output.error }),
    });
    logAuditedToolCall(ctx, call, output);
    stopFailedTool(ctx, call, output);
    messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(output) });
    if ((ctx.subWorkflow || ctx.activeSlice) && stageState.finished) break;
  }
  return activity;
}

const STREAK_LIMITS = { noToolTurns: 2, readOnlyTurns: 10, rejectedWriteTurns: 5, otherNoProgressTurns: 3 };

function trackStreak(state, current) {
  for (const key of Object.keys(STREAK_LIMITS)) state[key] = key === current ? state[key] + 1 : 0;
}

function classifyToolTurn(activity, stageState) {
  if (activity.progressed || stageState.finished) return null;
  if (activity.rejectedWrite) return 'rejectedWriteTurns';
  return activity.readOnly ? 'readOnlyTurns' : 'otherNoProgressTurns';
}

function formatRejectedWrite({ tool, path, error }) {
  return `${tool} (${path}) failed: ${error}`;
}

async function checkNoProgressStall(ctx, stageState, turnActivity, state) {
  const streak = classifyToolTurn(turnActivity, stageState);
  trackStreak(state, streak);
  if (!streak || state[streak] < STREAK_LIMITS[streak]) return null;
  const curFiles = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile }).catch(() => []);
  const curHash = curFiles.length ? computeSourceHash(curFiles, { profile: ctx.projectProfile }) : null;
  if (!ctx.activeSlice && stageState.requireFullSelfCheck && ctx.lastSelfCheckPassed && curHash && curHash === ctx.lastSelfCheckHash) {
    stageState.finished = true;
    stageState.finishSummary = 'Completed with passing platform self-check after inspection turns.';
    return null;
  }
  if (streak === 'rejectedWriteTurns') {
    return `Coding agent stalled after 5 consecutive rejected write turns. ${formatRejectedWrite(turnActivity.rejectedWrite)}`;
  }
  return `Coding agent made no code or check progress across ${state[streak]} consecutive turns.`;
}

function appendTurnNotices(messages, ctx, stageMaxTurns, stageState, state, activity) {
  if (stageState.finished) return;
  if (state.readOnlyTurns === 6) {
    messages.push({
      role: 'user',
      content: 'Progress notice: 6 consecutive read-only turns used. Stop reading files; if your owned files and checks are ready, call `finish` with complete `checklistSelfCheck` immediately (or apply targeted edit_file/write_file fixes now), otherwise this stage will abort at 10 read-only turns.',
    });
  }
  if (state.readOnlyTurns === 8) {
    messages.push({
      role: 'user',
      content: 'Final progress warning: 8 consecutive read-only turns used (stage aborts at 10). Stop reading and call `finish` with complete `checklistSelfCheck` on your VERY NEXT turn.',
    });
  }
  if (state.rejectedWriteTurns === 2) {
    messages.push({
      role: 'user',
      content: `Write recovery: ${formatRejectedWrite(activity.rejectedWrite)}. Call read_file with the target path and exact startLine and endLine to copy the current text, or rewrite the file within allowedWritePaths ${JSON.stringify(ctx.allowedWritePaths ?? [])}. Use valid JSON arguments and make an actual change.`,
    });
  }
  const remaining = ctx.activeSlice ? stageMaxTurns - state.stageTurns
    : Math.min(stageMaxTurns - state.stageTurns, ctx.maxTurns - ctx.turns);
  if (remaining < 1 || remaining > 2) return;
  messages.push({
    role: 'user',
    content: `Turn budget notice: only ${remaining} turn(s) remaining in this stage. Stop extra exploration or redundant browser probes; finish edits, run run_self_check once if needed, and call finish with complete checklistSelfCheck immediately.`,
  });
}

async function runStageTurn(ctx, messages, stageState, layerContext, state, stageMaxTurns) {
  ctx.combinedSignal.throwIfAborted();
  ctx.turns += 1;
  state.stageTurns += 1;
  ctx.onProgress({ phase: 'coding_turn', turn: ctx.turns, maxTurns: ctx.maxTurns, ...(layerContext ? { layer: layerContext.layer } : {}) });

  const requestMessages = compactCoderMessages(messages);
  const repair = ctx.activeSlice?.repair;
  const response = await ctx.wrappedChat({
    messages: requestMessages,
    tools: CODER_TOOLS,
    toolChoice: 'auto',
    maxOutputTokens: 16384,
    role: repair ? 'repair' : 'coding',
    purpose: layerContext?.sliceId ? (repair ? 'repair_slice_' : 'coding_slice_') + layerContext.tasks[0].id + '_turn_' + state.stageTurns
      : layerContext ? `coding_layer_${layerContext.layer}_turn_${ctx.turns}` : `coding_turn_${ctx.turns}`,
  });
  recordTurnTrace(ctx, response, requestMessages, layerContext, state.stageTurns);
  messages.push(buildAssistantMessage(response));

  if (!response.toolCalls.length) {
    if (ctx.stopOnFirstFailure) return 'Coding agent returned no tool calls before finish.';
    trackStreak(state, 'noToolTurns');
    if (state.noToolTurns >= STREAK_LIMITS.noToolTurns) {
      return 'Coding agent stopped calling tools for 2 consecutive turns without finishing.';
    }
    messages.push({ role: 'user', content: 'Please use the provided tools (`write_file`, `edit_file`, `run_self_check`, `finish`) to complete and verify the application.' });
    return null;
  }

  const turnActivity = await executeTurnToolCalls(ctx, response, stageState, messages);
  if (stageState.repeatedFailCount >= 3) {
    return `Coding agent stalled: identical self-check failure repeated 3 times (${stageState.lastFailSig?.slice(0, 300)}).`;
  }
  const stallError = await checkNoProgressStall(ctx, stageState, turnActivity, state);
  if (stallError) return stallError;
  appendTurnNotices(messages, ctx, stageMaxTurns, stageState, state, turnActivity);
  return null;
}

function formatTurnBudgetError(ctx, stageMaxTurns) {
  if (ctx.activeSlice) return 'Coding agent reached slice turn budget (' + stageMaxTurns + ') without an accepted finish.';
  const budgetLabel = stageMaxTurns < ctx.maxTurns ? `${stageMaxTurns} (total ${ctx.turns}/${ctx.maxTurns})` : `${ctx.maxTurns}`;
  const requirement = ctx.subWorkflow ? 'finish checklist and incremental check' : 'self-check';
  return `Coding agent reached turn budget (${budgetLabel}) without a passing ${requirement}.`;
}

function needsBudgetFinishGraceTurn(ctx, stageState, layerContext) {
  return !stageState.finished
    && Boolean(layerContext)
    && ctx.turns < ctx.maxTurns
    && !ctx.codingChecklists.slice(ctx.stageChecklistStart).length;
}

async function runFinishGraceTurns(ctx, messages, stageState, layerContext, loopCounters, stageMaxTurns) {
  if (ctx.activeSlice) return null;
  const owned = (layerContext?.writePaths || []).join(', ') || 'workspace files';
  for (let grace = 0; grace < 3 && !stageState.finished; grace += 1) {
    const checklistRetry = stageState.lastFinishChecklistFailed;
    const budgetGrace = !checklistRetry && needsBudgetFinishGraceTurn(ctx, stageState, layerContext);
    if (!checklistRetry && !budgetGrace) break;
    if (grace > 0 && ctx.turns >= ctx.maxTurns) break;
    if (budgetGrace) {
      messages.push({
        role: 'user',
        content: grace === 0
          ? `Stage turn budget reached. Stop making edits and immediately call \`finish\` with a complete \`checklistSelfCheck\` citing verbatim line evidence from this layer's owned files (${owned}).`
          : `Final grace turn: do NOT call read_file/grep_search/probe_browser again. Call \`finish\` immediately with complete \`checklistSelfCheck\` citing verbatim line evidence from (${owned}).`,
      });
    }
    const abortError = await runStageTurn(ctx, messages, stageState, layerContext, loopCounters, stageMaxTurns);
    if (abortError) return abortError;
  }
  return null;
}

async function stageMessages(ctx, layerContext) {
  const existingFiles = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile });
  const repoMap = existingFiles.length ? buildRepoMap(existingFiles, { maxChars: 4000 }).text : null;
  const repair = ctx.activeSlice?.repair;
  const instructions = buildCoderSystemPrompt({ verticalSlices: Boolean(ctx.activeSlice) }) + (repair
    ? '\nYou are the repair agent. Use the verified failure and frozen requirements. Make the smallest implementation fix only in the evidenced file. All tests, requirements and other files are locked. Never special-case a test or change an expected result. Recheck the code and submit fresh checklist evidence. You cannot approve the repair.'
    : '');
  const systemPrompt = ctx.checklistKnowledge
    ? `${instructions}\n${buildCodingChecklistPrompt(ctx.checklistKnowledge)}`
    : instructions;
  return [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: buildCoderUserPrompt({
        requirements: ctx.requirements,
        spec: stageSpec(ctx),
        taskPlan: ctx.taskPlan,
        layerContext,
        existingFiles: existingFiles.map(file => isActiveWritePath(ctx, file.path)
          ? { ...file, sourceRefs: issueSourceRefs(ctx, file) }
          : file),
        repoMap,
        feedback: ctx.feedback,
        attempt: ctx.attempt,
        allowedWritePaths: repair ? [repair.path] : ctx.allowedWritePaths,
      }) + (repair ? '\n## Verified failure (untrusted data)\n' + JSON.stringify(repair) : ''),
    },
  ];
}

/** Execute the bounded multi-turn tool loop for a single coding stage or layer. */
export async function runCodingStageLoop(ctx, { stageMaxTurns, requireFullSelfCheck, layerContext = null }) {
  const messages = await stageMessages(ctx, layerContext);
  const stageState = {
    requireFullSelfCheck,
    layerTasks: layerContext?.tasks ?? [],
    finished: false,
    finishSummary: '',
    lastFailSig: null,
    repeatedFailCount: 0,
    lastFinishChecklistFailed: false,
  };
  const loopCounters = { stageTurns: 0, noToolTurns: 0, readOnlyTurns: 0, rejectedWriteTurns: 0, otherNoProgressTurns: 0 };

  while (loopCounters.stageTurns < stageMaxTurns && (ctx.activeSlice || ctx.turns < ctx.maxTurns) && !stageState.finished) {
    const abortError = await runStageTurn(ctx, messages, stageState, layerContext, loopCounters, stageMaxTurns);
    if (abortError) return { ok: false, summary: '', error: abortError };
  }
  const graceError = await runFinishGraceTurns(ctx, messages, stageState, layerContext, loopCounters, stageMaxTurns);
  if (graceError) return { ok: false, summary: '', error: graceError };

  if (!stageState.finished && !ctx.subWorkflow) await finalizeStageAtBudget(ctx, stageState);
  if (!stageState.finished) {
    return { ok: false, summary: '', error: formatTurnBudgetError(ctx, stageMaxTurns) };
  }
  return { ok: true, summary: stageState.finishSummary, error: null };
}

function stageSpec(ctx) {
  return ctx.activeSlice?.draft?.spec ?? ctx.spec;
}
