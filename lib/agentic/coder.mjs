import { mkdir, mkdtemp, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from '../runtime/project-files.mjs';
import { installWebShell, validateWebDeliverySources, verifyWebShell } from '../runtime/web-delivery.mjs';
import { startWebRuntime } from '../runtime/web-runtime.mjs';
import { defaultSandboxExecutable } from '../runtime/sandbox-platform.mjs';
import { createWindowsSandbox } from '../runtime/windows-sandbox.mjs';
import { summarizeReceipts } from './llm.mjs';
import { CODER_TOOLS, buildCoderSystemPrompt, buildCoderUserPrompt } from './prompts/coder.mjs';
import {
  cleanupWorkspace,
  commitCandidateWorkspace,
  compactCoderMessages,
  computeSourceHash,
  scrubHostPaths,
  validateFilePathForTool,
} from './coder/workspace.mjs';
import { runCandidateNodeTests, runRuntimeSmoke, runSyntaxCheck } from './coder/self-check.mjs';
import { runDeclarativeBrowserProbe } from './coder/browser-probe.mjs';

export {
  CODER_TOOLS,
  buildCoderSystemPrompt,
  cleanupWorkspace,
  commitCandidateWorkspace,
  computeSourceHash,
};

/**
 * Controlled tool-loop Coding Agent operating inside an isolated workspace.
 * Writes/edits only whitelisted project files, runs sandboxed self-check + runtime smoke,
 * and freezes a verified Git commit on completion.
 */
export async function runAgenticCoder({
  llm,
  requirements,
  spec = null,
  taskPlan = null,
  layeredPlan = null,
  feedback = null,
  rootDir,
  initialFiles = [],
  baseCommit = null,
  baseWorkspace = null,
  executable = defaultSandboxExecutable(),
  useSandbox = Boolean(executable),
  startRuntime = startWebRuntime,
  runTests = null,
  browserSmoke = false,
  maxTurns = 14,
  timeoutMs = 240_000,
  attempt = 1,
  tracer = null,
  signal,
  onProgress = () => {},
} = {}) {
  if (!llm || typeof llm.chat !== 'function') throw new Error('runAgenticCoder requires an llm client with chat().');
  if (typeof requirements !== 'string' || !requirements.trim()) throw new Error('requirements text is required.');
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir)) throw new Error('rootDir must be an absolute path.');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('coding_timeout')), timeoutMs);
  const onAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const combinedSignal = controller.signal;

  const receipts = [];
  const wrappedChat = async opts => {
    const res = await llm.chat({ ...opts, signal: combinedSignal, role: 'coding' });
    if (res.receipt) receipts.push(res.receipt);
    return res;
  };

  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  const canonicalRoot = await realpath(rootDir);
  const workspace = await mkdtemp(path.join(canonicalRoot, 'agentic-candidate-'));

  let sandbox = null;
  let sandboxReady = false;
  const toolLog = [];
  const selfCheckHistory = [];
  let lastSelfCheckHash = null;
  let lastSelfCheckPassed = false;
  let turns = 0;

  try {
    await installWebShell({ workspace });
    if (Array.isArray(initialFiles) && initialFiles.length) {
      await applyProjectFiles({ workspace, files: validateWebDeliverySources(initialFiles) });
    }

    if (useSandbox && !runTests) {
      sandbox = createWindowsSandbox({ executable });
      await sandbox.preflight({ workspace, signal: combinedSignal });
      sandboxReady = true;
    }

    const executeSelfCheck = async () => {
      const files = await readProjectFiles(workspace);
      if (!files.some(file => file.path === 'src/app.mjs')) {
        return {
          ok: false,
          sourceHash: null,
          error: 'Missing required entry file src/app.mjs.',
        };
      }
      try {
        validateWebDeliverySources(files);
        await verifyWebShell({ workspace });
      } catch (cause) {
        return {
          ok: false,
          sourceHash: null,
          error: scrubHostPaths(cause?.message ?? 'Workspace validation failed.', workspace),
        };
      }
      const sourceHash = computeSourceHash(files);
      const syntax = await runSyntaxCheck(workspace, files, combinedSignal);
      let tests = { ok: false, skipped: true, passed: 0, failed: 0, failures: [], terminationConfirmed: true };
      let smoke = { ok: false, started: false, status: null, error: 'Skipped due to syntax error.', terminationConfirmed: true };
      if (syntax.ok) {
        tests = runTests
          ? await runTests({ workspace, files, signal: combinedSignal })
          : await runCandidateNodeTests({ workspace, files, sandbox: sandboxReady ? sandbox : null, signal: combinedSignal });
        smoke = await runRuntimeSmoke({ workspace, executable, startRuntime, browserSmoke, signal: combinedSignal });
      }
      const ok = Boolean(syntax.ok && tests.ok && smoke.ok);
      lastSelfCheckHash = sourceHash;
      lastSelfCheckPassed = ok;
      const report = { ok, sourceHash, syntax, tests, smoke };
      selfCheckHistory.push(report);
      const unitTestFile = files.find(file => /^tests\/.+\.test\.mjs$/u.test(file.path));
      if (unitTestFile) {
        tracer?.registerArtifact({
          nodeId: 'coding',
          name: `unit-tests-r${attempt}.test.mjs`,
          title: `编码单元测试样例（第 ${attempt} 轮 · ${unitTestFile.path}）`,
          stageId: 'export',
          kind: 'code',
          content: unitTestFile.content,
        });
      }
      tracer?.log(
        'coding',
        ok ? 'success' : 'warn',
        'self_check',
        `自检${ok ? '通过' : '未通过'}：语法检查 ${syntax.checked} 文件（${syntax.errors.length} 错），单元测试 ${tests.passed} 通过 / ${tests.failed} 失败，运行时冒烟 HTTP ${smoke.status ?? '—'}。`,
        !ok ? JSON.stringify({ syntaxErrors: syntax.errors, testFailures: tests.failures, smokeError: smoke.error, browserSmoke: smoke.browserSmoke?.error }, null, 2) : null,
      );
      onProgress({ phase: 'self_check', ok, syntaxOk: syntax.ok, testsPassed: tests.passed, testsFailed: tests.failed, smokeStatus: smoke.status });
      return report;
    };

    const executeIncrementalLayerCheck = async () => {
      const files = await readProjectFiles(workspace);
      if (!files.length) {
        return { ok: false, error: 'No workspace files written in this layer yet.' };
      }
      try {
        validateProjectFiles(files);
        await verifyWebShell({ workspace });
      } catch (cause) {
        return { ok: false, error: scrubHostPaths(cause?.message ?? 'Workspace validation failed.', workspace) };
      }
      const syntax = await runSyntaxCheck(workspace, files, combinedSignal);
      let tests = { ok: true, skipped: true, passed: 0, failed: 0, failures: [], terminationConfirmed: true };
      const hasUnitTests = files.some(f => /^tests\/.+\.test\.mjs$/u.test(f.path));
      if (syntax.ok && hasUnitTests && files.some(f => f.path === 'src/app.mjs')) {
        tests = runTests
          ? await runTests({ workspace, files, signal: combinedSignal })
          : await runCandidateNodeTests({ workspace, files, sandbox: sandboxReady ? sandbox : null, signal: combinedSignal });
      }
      const ok = Boolean(syntax.ok && tests.ok);
      tracer?.log(
        'coding',
        ok ? 'success' : 'warn',
        'layer_check',
        `分层增量检查${ok ? '通过' : '未通过'}：语法检查 ${syntax.checked} 文件（${syntax.errors.length} 错）${hasUnitTests ? `，单测回归 ${tests.passed} 通过 / ${tests.failed} 失败` : ''}。`,
      );
      return { ok, syntax, tests };
    };

    const rawLayers = Array.isArray(layeredPlan?.layers) && layeredPlan.layers.length >= 2 && attempt === 1 && !feedback
      ? layeredPlan.layers
      : null;
    const tasksById = new Map((taskPlan?.tasks ?? []).map(t => [t.id, t]));
    const taskStatuses = {};
    for (const t of taskPlan?.tasks ?? []) {
      taskStatuses[t.id] = {
        status: 'pending',
        layer: t.cpm?.layer ?? 0,
        commitSha: null,
        writtenFiles: [],
        durationMs: null,
      };
    }
    const emitTaskStatuses = () => {
      if (Object.keys(taskStatuses).length) {
        onProgress({ phase: 'task_status', taskStatuses: structuredClone(taskStatuses) });
      }
    };
    const layerCommits = [];
    let gitInitialized = false;
    let lastCommittedSha = baseCommit;
    let lastShellHash = null;

    const runCodingStageLoop = async ({ stageMaxTurns, requireFullSelfCheck, layerContext = null }) => {
      const existingFiles = await readProjectFiles(workspace);
      const messages = [
        { role: 'system', content: buildCoderSystemPrompt() },
        { role: 'user', content: buildCoderUserPrompt({ requirements, spec, taskPlan, layerContext, existingFiles, feedback }) },
      ];

      let finished = false;
      let finishSummary = '';
      let noProgressTurns = 0;
      let lastFailSig = null;
      let repeatedFailCount = 0;
      let stageTurns = 0;

      while (stageTurns < stageMaxTurns && turns < maxTurns && !finished) {
        combinedSignal.throwIfAborted();
        turns += 1;
        stageTurns += 1;
        onProgress({ phase: 'coding_turn', turn: turns, maxTurns, ...(layerContext ? { layer: layerContext.layer } : {}) });

        const requestMessages = compactCoderMessages(messages);
        const response = await wrappedChat({
          messages: requestMessages,
          tools: CODER_TOOLS,
          toolChoice: 'auto',
          maxOutputTokens: 16384,
          purpose: layerContext ? `coding_layer_${layerContext.layer}_turn_${turns}` : `coding_turn_${turns}`,
        });
        if (stageTurns === 1 || response.toolCalls.some(c => c.name === 'finish')) {
          tracer?.recordPrompt('coding', {
            role: 'coding',
            purpose: layerContext
              ? `coding_attempt_${attempt}_layer_${layerContext.layer}_turn_${turns}`
              : `coding_attempt_${attempt}_turn_${turns}`,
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

        const assistantMsg = {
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
        };
        messages.push(assistantMsg);

        if (!response.toolCalls.length) {
          noProgressTurns += 1;
          if (noProgressTurns >= 2) {
            return {
              ok: false,
              summary: '',
              error: 'Coding agent stopped calling tools for 2 consecutive turns without finishing.',
            };
          }
          messages.push({
            role: 'user',
            content: 'Please use the provided tools (`write_file`, `edit_file`, `run_self_check`, `finish`) to complete and verify the application.',
          });
          continue;
        }

        let mutatedInTurn = false;
        let ranCheckInTurn = false;
        let readInTurn = false;

        for (const call of response.toolCalls) {
          combinedSignal.throwIfAborted();
          let output;
          if (call.parseError || !call.arguments || typeof call.arguments !== 'object') {
            const truncationHint = response.finishReason === 'length'
              ? ' Your response hit the max output token limit and truncated the JSON arguments. Write only 1–2 files per turn (or use targeted edit_file) so tool arguments complete cleanly.'
              : '';
            output = { ok: false, error: `Invalid JSON arguments: ${call.parseError || 'expected object'}.${truncationHint}` };
          } else if (call.name === 'list_files') {
            const files = await readProjectFiles(workspace);
            readInTurn = true;
            output = { ok: true, files: files.map(file => ({ path: file.path, bytes: Buffer.byteLength(file.content, 'utf8') })) };
          } else if (call.name === 'read_file') {
            const check = validateFilePathForTool(call.arguments.path);
            if (!check.ok) {
              output = check;
            } else {
              const files = await readProjectFiles(workspace);
              const found = files.find(file => file.path === check.path);
              if (found) readInTurn = true;
              output = found
                ? { ok: true, path: found.path, content: found.content }
                : { ok: false, error: `File not found: ${check.path}` };
            }
          } else if (call.name === 'write_file') {
            const check = validateFilePathForTool(call.arguments.path);
            if (!check.ok) {
              output = check;
            } else if (typeof call.arguments.content !== 'string') {
              output = { ok: false, error: 'content must be a UTF-8 string.' };
            } else {
              try {
                const existing = await readProjectFiles(workspace);
                const merged = [...existing.filter(file => file.path !== check.path), { path: check.path, content: call.arguments.content }];
                validateProjectFiles(merged);
                if (merged.some(file => file.path === 'src/app.mjs')) {
                  validateWebDeliverySources(merged);
                } else {
                  validateWebDeliverySources([...merged, { path: 'src/app.mjs', content: 'export async function createApp() {}' }]);
                }
                await applyProjectFiles({ workspace, files: [{ path: check.path, content: call.arguments.content }] });
                mutatedInTurn = true;
                output = { ok: true, path: check.path, bytes: Buffer.byteLength(call.arguments.content, 'utf8') };
              } catch (cause) {
                output = { ok: false, error: scrubHostPaths(cause?.message ?? 'write_file failed', workspace) };
              }
            }
          } else if (call.name === 'edit_file') {
            const check = validateFilePathForTool(call.arguments.path);
            if (!check.ok) {
              output = check;
            } else if (typeof call.arguments.target !== 'string' || !call.arguments.target || typeof call.arguments.replacement !== 'string') {
              output = { ok: false, error: 'target (non-empty string) and replacement (string) are required.' };
            } else {
              const existing = await readProjectFiles(workspace);
              const current = existing.find(file => file.path === check.path);
              if (!current) {
                output = { ok: false, error: `File not found: ${check.path}` };
              } else {
                const parts = current.content.split(call.arguments.target);
                if (parts.length === 1) {
                  output = { ok: false, error: `Target string not found in ${check.path}. Call read_file to inspect exact contents, or use write_file to replace the whole file cleanly.` };
                } else if (parts.length > 2 && call.arguments.replace_all !== true) {
                  output = { ok: false, error: `Target matched ${parts.length - 1} occurrences in ${check.path}. Provide more surrounding context or set replace_all: true.` };
                } else {
                  const updated = call.arguments.replace_all === true
                    ? parts.join(call.arguments.replacement)
                    : current.content.replace(call.arguments.target, () => call.arguments.replacement);
                  try {
                    const merged = [...existing.filter(file => file.path !== check.path), { path: check.path, content: updated }];
                    if (merged.some(file => file.path === 'src/app.mjs')) validateWebDeliverySources(merged);
                    await applyProjectFiles({ workspace, files: [{ path: check.path, content: updated }] });
                    mutatedInTurn = true;
                    output = { ok: true, path: check.path, replacements: call.arguments.replace_all ? parts.length - 1 : 1 };
                  } catch (cause) {
                    output = { ok: false, error: scrubHostPaths(cause?.message ?? 'edit_file failed', workspace) };
                  }
                }
              }
            }
          } else if (call.name === 'delete_file') {
            const check = validateFilePathForTool(call.arguments.path);
            if (!check.ok) {
              output = check;
            } else if (check.path === 'src/app.mjs') {
              output = { ok: false, error: 'Cannot delete required entry file src/app.mjs.' };
            } else {
              const existing = await readProjectFiles(workspace);
              if (!existing.some(file => file.path === check.path)) {
                output = { ok: false, error: `File not found: ${check.path}` };
              } else {
                await unlink(path.join(workspace, ...check.path.split('/')));
                mutatedInTurn = true;
                output = { ok: true, deleted: check.path };
              }
            }
          } else if (call.name === 'run_self_check') {
            ranCheckInTurn = true;
            output = await executeSelfCheck();
            if (!output.ok) {
              const sig = JSON.stringify({
                e: output.error ?? null,
                s: (output.syntax?.errors ?? []).map(x => `${x.file}:${x.error?.slice(0, 80)}`),
                t: (output.tests?.failures ?? []).map(x => `${x.name}:${x.message?.slice(0, 100)}`),
                m: output.smoke?.error?.slice(0, 100) ?? null,
              });
              if (sig === lastFailSig) repeatedFailCount += 1;
              else { lastFailSig = sig; repeatedFailCount = 1; }
            } else {
              lastFailSig = null;
              repeatedFailCount = 0;
            }
          } else if (call.name === 'probe_browser') {
            ranCheckInTurn = true;
            if (!browserSmoke) {
              output = { ok: true, skipped: true, reason: 'Headless browser probing is disabled in this environment.' };
            } else {
              const files = await readProjectFiles(workspace);
              if (!files.some(file => file.path === 'src/app.mjs')) {
                output = { ok: false, error: 'Missing required entry file src/app.mjs.' };
              } else {
                output = await runDeclarativeBrowserProbe({
                  workspace,
                  executable,
                  startRuntime,
                  viewport: call.arguments.viewport,
                  initialPath: call.arguments.path,
                  steps: call.arguments.steps,
                  signal: combinedSignal,
                });
              }
            }
          } else if (call.name === 'finish') {
            const files = await readProjectFiles(workspace);
            if (!requireFullSelfCheck) {
              ranCheckInTurn = true;
              const layerCheck = await executeIncrementalLayerCheck();
              if (layerCheck.ok) {
                finished = true;
                finishSummary = typeof call.arguments.summary === 'string' ? call.arguments.summary.trim() : '';
                output = { ok: true, accepted: true, layerCheck };
              } else {
                output = {
                  ok: false,
                  accepted: false,
                  error: 'Cannot finish layer while syntax or regression check fails. Fix the reported issues and try again.',
                  layerCheck,
                };
              }
            } else {
              const currentHash = files.length ? computeSourceHash(files) : null;
              let checkResult = null;
              if (!lastSelfCheckPassed || lastSelfCheckHash !== currentHash) {
                ranCheckInTurn = true;
                checkResult = await executeSelfCheck();
              }
              if (lastSelfCheckPassed && lastSelfCheckHash === computeSourceHash(await readProjectFiles(workspace))) {
                finished = true;
                finishSummary = typeof call.arguments.summary === 'string' ? call.arguments.summary.trim() : '';
                output = { ok: true, accepted: true, ...(checkResult ? { selfCheck: checkResult } : {}) };
              } else {
                output = {
                  ok: false,
                  accepted: false,
                  error: 'Cannot finish while run_self_check fails. Fix the reported issues and try again.',
                  selfCheck: checkResult,
                };
              }
            }
          } else {
            output = { ok: false, error: `Unknown tool: ${call.name}` };
          }

          toolLog.push({ turn: turns, tool: call.name, ok: Boolean(output?.ok) });
          if (['write_file', 'edit_file', 'delete_file', 'probe_browser', 'finish'].includes(call.name)) {
            const target = call.arguments?.path || call.arguments?.viewport || '';
            tracer?.log(
              'coding',
              output?.ok ? 'info' : 'warn',
              `tool:${call.name}`,
              `Turn ${turns} · ${call.name}${target ? ` (${target})` : ''} → ${output?.ok ? '成功' : `失败：${output?.error || 'error'}`}`,
              call.name === 'probe_browser' ? JSON.stringify(output?.steps || output?.error, null, 2) : null,
            );
          }
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify(output),
          });
        }

        if (repeatedFailCount >= 3) {
          return {
            ok: false,
            summary: '',
            error: `Coding agent stalled: identical self-check failure repeated 3 times (${lastFailSig?.slice(0, 300)}).`,
          };
        }

        if (mutatedInTurn || ranCheckInTurn || finished) {
          noProgressTurns = 0;
        } else {
          noProgressTurns += 1;
          const stallLimit = readInTurn ? 10 : 3;
          if (noProgressTurns >= stallLimit) {
            const curFiles = await readProjectFiles(workspace).catch(() => []);
            const curHash = curFiles.length ? computeSourceHash(curFiles) : null;
            if (requireFullSelfCheck && lastSelfCheckPassed && curHash && curHash === lastSelfCheckHash) {
              finished = true;
              finishSummary = 'Completed with passing platform self-check after inspection turns.';
              break;
            }
            return {
              ok: false,
              summary: '',
              error: `Coding agent made no code or check progress across ${noProgressTurns} consecutive turns.`,
            };
          }
        }
      }

      if (!finished) {
        const curFiles = await readProjectFiles(workspace);
        if (!requireFullSelfCheck) {
          const check = await executeIncrementalLayerCheck();
          if (check.ok) {
            finished = true;
            finishSummary = 'Completed incremental layer at budget boundary.';
          }
        } else if (curFiles.some(file => file.path === 'src/app.mjs')) {
          const curHash = computeSourceHash(curFiles);
          if (!lastSelfCheckPassed || lastSelfCheckHash !== curHash) {
            await executeSelfCheck();
          }
          if (lastSelfCheckPassed && lastSelfCheckHash === curHash) {
            finished = true;
            finishSummary = 'Completed at turn limit with passing platform self-check.';
          }
        }
      }
      if (!finished) {
        return {
          ok: false,
          summary: '',
          error: `Coding agent reached turn budget (${maxTurns}) without a passing self-check.`,
        };
      }
      return { ok: true, summary: finishSummary, error: null };
    };

    let finishSummary = '';

    if (rawLayers) {
      const upstreamLockedFiles = new Set();
      for (let idx = 0; idx < rawLayers.length; idx += 1) {
        const layerDef = rawLayers[idx];
        const isFinalLayer = idx === rawLayers.length - 1;
        const layerTaskIds = layerDef.taskIds;
        const layerTasks = layerTaskIds.map(id => tasksById.get(id)).filter(Boolean);
        const layerWritePaths = [...new Set(layerTasks.flatMap(t => t.writePaths ?? []))];
        const layerStartedAt = Date.now();

        for (const tid of layerTaskIds) {
          taskStatuses[tid] = {
            status: 'running',
            layer: layerDef.layer,
            commitSha: null,
            writtenFiles: [],
            durationMs: null,
          };
        }
        emitTaskStatuses();
        tracer?.log(
          'coding',
          'info',
          'layer_start',
          `增量分层编码 Layer ${layerDef.layer} 启动：任务 ${layerTaskIds.join(', ')}（计划写入：${layerWritePaths.join(', ') || '按需'}）。`,
        );

        const currentWorkspaceFiles = await readProjectFiles(workspace);
        const existingPathSet = new Set(currentWorkspaceFiles.map(f => f.path));
        const hasMissingExclusivePaths = layerWritePaths.some(p => !existingPathSet.has(p));
        const needsModelCall = idx === 0 || hasMissingExclusivePaths || (isFinalLayer && !lastSelfCheckPassed);

        if (needsModelCall) {
          const remainingLayers = rawLayers.length - idx;
          const remainingTurns = Math.max(1, maxTurns - turns);
          const layerTurnBudget = isFinalLayer
            ? remainingTurns
            : Math.max(2, Math.floor(remainingTurns / remainingLayers));

          const stageOutcome = await runCodingStageLoop({
            stageMaxTurns: layerTurnBudget,
            requireFullSelfCheck: isFinalLayer,
            layerContext: {
              layer: layerDef.layer,
              totalLayers: rawLayers.length,
              isFinalLayer,
              tasks: layerTasks,
              writePaths: layerWritePaths,
              upstreamLockedFiles: [...upstreamLockedFiles],
            },
          });
          if (!stageOutcome.ok) {
            for (const tid of layerTaskIds) {
              taskStatuses[tid] = {
                ...taskStatuses[tid],
                status: 'failed',
                durationMs: Date.now() - layerStartedAt,
              };
            }
            emitTaskStatuses();
            return {
              status: 'failed',
              workspace,
              candidateCommit: null,
              sourceHash: null,
              shellHash: null,
              files: await readProjectFiles(workspace).catch(() => []),
              summary: '',
              turns,
              selfChecks: selfCheckHistory,
              toolCalls: toolLog,
              layerCommits,
              taskStatuses,
              usage: summarizeReceipts(receipts),
              receipts,
              error: stageOutcome.error,
            };
          }
          finishSummary = stageOutcome.summary || finishSummary;
        } else {
          // Upstream layer already created all target files cleanly; run incremental check without wasting an LLM call
          if (isFinalLayer) {
            const curHash = computeSourceHash(currentWorkspaceFiles);
            if (!lastSelfCheckPassed || lastSelfCheckHash !== curHash) {
              const checkRes = await executeSelfCheck();
              if (!checkRes.ok) {
                for (const tid of layerTaskIds) {
                  taskStatuses[tid] = { ...taskStatuses[tid], status: 'failed', durationMs: Date.now() - layerStartedAt };
                }
                emitTaskStatuses();
                return {
                  status: 'failed',
                  workspace,
                  candidateCommit: null,
                  sourceHash: null,
                  shellHash: null,
                  files: currentWorkspaceFiles,
                  summary: '',
                  turns,
                  selfChecks: selfCheckHistory,
                  toolCalls: toolLog,
                  layerCommits,
                  taskStatuses,
                  usage: summarizeReceipts(receipts),
                  receipts,
                  error: checkRes.error || 'Final layer integration self-check failed.',
                };
              }
            }
          } else {
            await executeIncrementalLayerCheck();
          }
        }

        const layerFiles = await readProjectFiles(workspace);
        if (isFinalLayer) {
          validateWebDeliverySources(layerFiles);
        } else {
          validateProjectFiles(layerFiles);
        }
        await verifyWebShell({ workspace });
        const commitMessage = `feat(layer-${layerDef.layer}): ${layerTaskIds.join(', ')}${isFinalLayer ? ' (integration)' : ''}`;
        const committed = await commitCandidateWorkspace({
          workspace,
          files: layerFiles,
          baseCommit: gitInitialized ? null : baseCommit,
          baseWorkspace: gitInitialized ? null : baseWorkspace,
          commitMessage,
          appendCommit: gitInitialized,
          signal: combinedSignal,
        });
        gitInitialized = true;
        lastCommittedSha = committed.candidateCommit;
        lastShellHash = committed.shellHash;

        const layerDurationMs = Date.now() - layerStartedAt;
        const writtenList = layerFiles.map(f => f.path);
        for (const p of writtenList) upstreamLockedFiles.add(p);
        layerCommits.push({
          layer: layerDef.layer,
          taskIds: layerTaskIds,
          commitSha: committed.candidateCommit,
          message: commitMessage,
          fileCount: writtenList.length,
          durationMs: layerDurationMs,
        });
        for (const tid of layerTaskIds) {
          const taskObj = tasksById.get(tid);
          const taskFiles = (taskObj?.writePaths ?? []).filter(p => writtenList.includes(p));
          taskStatuses[tid] = {
            status: 'passed',
            layer: layerDef.layer,
            commitSha: committed.candidateCommit,
            writtenFiles: taskFiles.length ? taskFiles : writtenList,
            durationMs: layerDurationMs,
          };
        }
        emitTaskStatuses();
        tracer?.log(
          'coding',
          'success',
          'layer_commit',
          `Layer ${layerDef.layer} 增量提交完成（${committed.candidateCommit.slice(0, 8)} · ${commitMessage}，共 ${writtenList.length} 文件）。`,
        );
      }
    } else {
      for (const tid of Object.keys(taskStatuses)) {
        taskStatuses[tid] = { ...taskStatuses[tid], status: 'running' };
      }
      emitTaskStatuses();
      const stageStart = Date.now();
      const stageOutcome = await runCodingStageLoop({
        stageMaxTurns: maxTurns,
        requireFullSelfCheck: true,
        layerContext: null,
      });
      if (!stageOutcome.ok) {
        for (const tid of Object.keys(taskStatuses)) {
          taskStatuses[tid] = { ...taskStatuses[tid], status: 'failed', durationMs: Date.now() - stageStart };
        }
        emitTaskStatuses();
        return {
          status: 'failed',
          workspace,
          candidateCommit: null,
          sourceHash: null,
          shellHash: null,
          files: await readProjectFiles(workspace).catch(() => []),
          summary: '',
          turns,
          selfChecks: selfCheckHistory,
          toolCalls: toolLog,
          layerCommits,
          taskStatuses,
          usage: summarizeReceipts(receipts),
          receipts,
          error: stageOutcome.error,
        };
      }
      finishSummary = stageOutcome.summary;
      const finalFiles = validateWebDeliverySources(await readProjectFiles(workspace));
      await verifyWebShell({ workspace });
      const commitMessage = attempt > 1
        ? `fix(rework-r${attempt}): address review and acceptance feedback`
        : 'feat(layer-0): complete single-layer candidate';
      const committed = await commitCandidateWorkspace({
        workspace,
        files: finalFiles,
        baseCommit,
        baseWorkspace,
        commitMessage,
        appendCommit: false,
        signal: combinedSignal,
      });
      gitInitialized = true;
      lastCommittedSha = committed.candidateCommit;
      lastShellHash = committed.shellHash;
      const writtenList = finalFiles.map(f => f.path);
      layerCommits.push({
        layer: 0,
        taskIds: Object.keys(taskStatuses),
        commitSha: committed.candidateCommit,
        message: commitMessage,
        fileCount: writtenList.length,
        durationMs: Date.now() - stageStart,
      });
      for (const tid of Object.keys(taskStatuses)) {
        const taskObj = tasksById.get(tid);
        const taskFiles = (taskObj?.writePaths ?? []).filter(p => writtenList.includes(p));
        taskStatuses[tid] = {
          status: 'passed',
          layer: taskStatuses[tid].layer ?? 0,
          commitSha: committed.candidateCommit,
          writtenFiles: taskFiles.length ? taskFiles : writtenList,
          durationMs: Date.now() - stageStart,
        };
      }
      emitTaskStatuses();
    }

    const validatedFiles = validateWebDeliverySources(await readProjectFiles(workspace));
    const sourceHash = computeSourceHash(validatedFiles);

    return {
      status: 'completed',
      workspace,
      candidateCommit: lastCommittedSha,
      sourceHash,
      shellHash: lastShellHash,
      files: validatedFiles,
      summary: finishSummary,
      turns,
      selfChecks: selfCheckHistory,
      toolCalls: toolLog,
      layerCommits,
      taskStatuses,
      usage: summarizeReceipts(receipts),
      receipts,
      error: null,
    };
  } catch (cause) {
    return {
      status: 'failed',
      workspace,
      candidateCommit: null,
      sourceHash: null,
      shellHash: null,
      files: await readProjectFiles(workspace).catch(() => []),
      summary: '',
      turns,
      selfChecks: selfCheckHistory,
      toolCalls: toolLog,
      usage: summarizeReceipts(receipts),
      receipts,
      error: scrubHostPaths(cause?.message ?? 'Coding agent failed unexpectedly.', workspace),
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
  }
}
