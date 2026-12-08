import { readProjectFiles, validateProjectFiles } from '../../runtime/project-files.mjs';
import { validateWebDeliverySources, verifyWebShell } from '../../runtime/web-delivery.mjs';
import { CODER_TOOLS, buildCoderSystemPrompt, buildCoderUserPrompt } from '../prompts/coder.mjs';
import { compactCoderMessages, computeSourceHash, scrubHostPaths } from './workspace.mjs';
import { runCandidateNodeTests, runRuntimeSmoke, runSyntaxCheck } from './self-check.mjs';
import { dispatchCoderToolCall } from './tool-handlers.mjs';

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

/**
 * Run full workspace self-check (syntax, unit tests, runtime/browser smoke) and record truthful metrics.
 * @param {Object} ctx
 */
export async function executeSelfCheck(ctx) {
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
  let tests = normalizeTestsResult({ ok: false, skipped: true, status: 'skipped', passed: 0, failed: 0, failures: [], terminationConfirmed: true });
  let smoke = { ok: false, started: false, status: null, error: 'Skipped due to syntax error.', terminationConfirmed: true };
  if (syntax.ok) {
    const rawTests = ctx.runTests
      ? await ctx.runTests({ workspace: ctx.workspace, files, signal: ctx.combinedSignal })
      : await runCandidateNodeTests({ workspace: ctx.workspace, files, sandbox: ctx.sandboxReady ? ctx.sandbox : null, signal: ctx.combinedSignal });
    tests = normalizeTestsResult(rawTests);
    smoke = await runRuntimeSmoke({
      workspace: ctx.workspace,
      executable: ctx.executable,
      startRuntime: ctx.startRuntime,
      browserSmoke: ctx.browserSmoke,
      signal: ctx.combinedSignal,
    });
  }
  const testsAcceptable = Boolean(tests.ok || tests.skipped);
  const ok = Boolean(syntax.ok && testsAcceptable && smoke.ok);
  ctx.lastSelfCheckHash = sourceHash;
  ctx.lastSelfCheckPassed = ok;
  const report = { ok, sourceHash, syntax, tests, smoke };
  ctx.selfCheckHistory.push(report);

  const unitTestFile = files.find(file => /^tests\/.+\.test\.mjs$/u.test(file.path));
  if (unitTestFile) {
    ctx.tracer?.registerArtifact({
      nodeId: 'coding',
      name: `unit-tests-r${ctx.attempt}.test.mjs`,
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
  return report;
}

/**
 * Run lightweight incremental layer check without falsely marking skipped tests as passed.
 * @param {Object} ctx
 */
export async function executeIncrementalLayerCheck(ctx) {
  const files = await readProjectFiles(ctx.workspace);
  if (!files.length) return { ok: false, error: 'No workspace files written in this layer yet.' };
  try {
    validateProjectFiles(files);
    await verifyWebShell({ workspace: ctx.workspace });
  } catch (cause) {
    return { ok: false, error: scrubHostPaths(cause?.message ?? 'Workspace validation failed.', ctx.workspace) };
  }
  const syntax = await runSyntaxCheck(ctx.workspace, files, ctx.combinedSignal);
  let tests = normalizeTestsResult({ ok: false, skipped: true, status: 'skipped', passed: 0, failed: 0, failures: [], terminationConfirmed: true });
  const hasUnitTests = files.some(f => /^tests\/.+\.test\.mjs$/u.test(f.path));
  if (syntax.ok && hasUnitTests && files.some(f => f.path === 'src/app.mjs')) {
    const rawTests = ctx.runTests
      ? await ctx.runTests({ workspace: ctx.workspace, files, signal: ctx.combinedSignal })
      : await runCandidateNodeTests({ workspace: ctx.workspace, files, sandbox: ctx.sandboxReady ? ctx.sandbox : null, signal: ctx.combinedSignal });
    tests = normalizeTestsResult(rawTests);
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

function recordTurnTrace(ctx, response, requestMessages, layerContext, stageTurns) {
  if (stageTurns !== 1 && !response.toolCalls.some(c => c.name === 'finish')) return;
  ctx.tracer?.recordPrompt('coding', {
    role: 'coding',
    purpose: layerContext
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
  const curFiles = await readProjectFiles(ctx.workspace);
  if (!stageState.requireFullSelfCheck) {
    const check = await ctx.executeIncrementalLayerCheck();
    if (check.ok) {
      stageState.finished = true;
      stageState.finishSummary = 'Completed incremental layer at budget boundary.';
    }
    return;
  }
  if (!curFiles.some(file => file.path === 'src/app.mjs')) return;
  const curHash = computeSourceHash(curFiles);
  if (!ctx.lastSelfCheckPassed || ctx.lastSelfCheckHash !== curHash) {
    await ctx.executeSelfCheck();
  }
  if (ctx.lastSelfCheckPassed && ctx.lastSelfCheckHash === curHash) {
    stageState.finished = true;
    stageState.finishSummary = 'Completed at turn limit with passing platform self-check.';
  }
}

/**
 * Execute the bounded multi-turn tool loop for a single coding stage or layer.
 * @param {Object} ctx
 * @param {{ stageMaxTurns: number, requireFullSelfCheck: boolean, layerContext?: Object|null }} stageOptions
 */
export async function runCodingStageLoop(ctx, { stageMaxTurns, requireFullSelfCheck, layerContext = null }) {
  const existingFiles = await readProjectFiles(ctx.workspace);
  const messages = [
    { role: 'system', content: buildCoderSystemPrompt() },
    {
      role: 'user',
      content: buildCoderUserPrompt({
        requirements: ctx.requirements,
        spec: ctx.spec,
        taskPlan: ctx.taskPlan,
        layerContext,
        existingFiles,
        feedback: ctx.feedback,
      }),
    },
  ];
  const stageState = {
    requireFullSelfCheck,
    finished: false,
    finishSummary: '',
    lastFailSig: null,
    repeatedFailCount: 0,
  };
  let noProgressTurns = 0;
  let stageTurns = 0;

  while (stageTurns < stageMaxTurns && ctx.turns < ctx.maxTurns && !stageState.finished) {
    ctx.combinedSignal.throwIfAborted();
    ctx.turns += 1;
    stageTurns += 1;
    ctx.onProgress({ phase: 'coding_turn', turn: ctx.turns, maxTurns: ctx.maxTurns, ...(layerContext ? { layer: layerContext.layer } : {}) });

    const requestMessages = compactCoderMessages(messages);
    const response = await ctx.wrappedChat({
      messages: requestMessages,
      tools: CODER_TOOLS,
      toolChoice: 'auto',
      maxOutputTokens: 16384,
      purpose: layerContext ? `coding_layer_${layerContext.layer}_turn_${ctx.turns}` : `coding_turn_${ctx.turns}`,
    });
    recordTurnTrace(ctx, response, requestMessages, layerContext, stageTurns);

    messages.push({
      role: 'assistant',
      content: response.content || null,
      ...(response.toolCalls.length
        ? {
          tool_calls: response.toolCalls.map(call => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.argumentsText || '{}' },
          })),
        }
        : {}),
    });

    if (!response.toolCalls.length) {
      noProgressTurns += 1;
      if (noProgressTurns >= 2) {
        return { ok: false, summary: '', error: 'Coding agent stopped calling tools for 2 consecutive turns without finishing.' };
      }
      messages.push({ role: 'user', content: 'Please use the provided tools (`write_file`, `edit_file`, `run_self_check`, `finish`) to complete and verify the application.' });
      continue;
    }

    let mutatedInTurn = false;
    let ranCheckInTurn = false;
    let readInTurn = false;
    for (const call of response.toolCalls) {
      ctx.combinedSignal.throwIfAborted();
      const { output, mutated, ranCheck, read } = await dispatchCoderToolCall(ctx, call, response, stageState);
      mutatedInTurn ||= mutated;
      ranCheckInTurn ||= ranCheck;
      readInTurn ||= read;
      ctx.toolLog.push({ turn: ctx.turns, tool: call.name, ok: Boolean(output?.ok) });
      if (['write_file', 'edit_file', 'delete_file', 'probe_browser', 'finish'].includes(call.name)) {
        const target = call.arguments?.path || call.arguments?.viewport || '';
        ctx.tracer?.log(
          'coding',
          output?.ok ? 'info' : 'warn',
          `tool:${call.name}`,
          `Turn ${ctx.turns} · ${call.name}${target ? ` (${target})` : ''} → ${output?.ok ? '成功' : `失败：${output?.error || 'error'}`}`,
          call.name === 'probe_browser' ? JSON.stringify(output?.steps || output?.error, null, 2) : null,
        );
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(output) });
    }

    if (stageState.repeatedFailCount >= 3) {
      return { ok: false, summary: '', error: `Coding agent stalled: identical self-check failure repeated 3 times (${stageState.lastFailSig?.slice(0, 300)}).` };
    }
    if (mutatedInTurn || ranCheckInTurn || stageState.finished) {
      noProgressTurns = 0;
    } else {
      noProgressTurns += 1;
      if (noProgressTurns >= (readInTurn ? 10 : 3)) {
        const curFiles = await readProjectFiles(ctx.workspace).catch(() => []);
        const curHash = curFiles.length ? computeSourceHash(curFiles) : null;
        if (requireFullSelfCheck && ctx.lastSelfCheckPassed && curHash && curHash === ctx.lastSelfCheckHash) {
          stageState.finished = true;
          stageState.finishSummary = 'Completed with passing platform self-check after inspection turns.';
          break;
        }
        return { ok: false, summary: '', error: `Coding agent made no code or check progress across ${noProgressTurns} consecutive turns.` };
      }
    }
  }

  if (!stageState.finished) await finalizeStageAtBudget(ctx, stageState);
  if (!stageState.finished) {
    return { ok: false, summary: '', error: `Coding agent reached turn budget (${ctx.maxTurns}) without a passing self-check.` };
  }
  return { ok: true, summary: stageState.finishSummary, error: null };
}
