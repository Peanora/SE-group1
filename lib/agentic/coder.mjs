import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from '../runtime/project-files.mjs';
import { resolveProjectProfile } from '../runtime/project-profile.mjs';
import { installWebShell, validateWebDeliverySources, verifyWebShell } from '../runtime/web-delivery.mjs';
import { startWebRuntime } from '../runtime/web-runtime.mjs';
import { defaultSandboxExecutable } from '../runtime/sandbox-platform.mjs';
import { createWindowsSandbox } from '../runtime/windows-sandbox.mjs';
import { summarizeReceipts } from './llm.mjs';
import { CODER_TOOLS, buildCoderSystemPrompt } from './prompts/coder.mjs';
import { cleanupWorkspace, commitCandidateWorkspace, computeSourceHash, scrubHostPaths } from './coder/workspace.mjs';
import { executeIncrementalLayerCheck, executeSelfCheck, runCodingStageLoop } from './coder/stage-loop.mjs';
import { readReviewKnowledge } from './review/knowledge.mjs';
import { minimalEnv, runProcess } from '../runtime/managed-process.mjs';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export {
  CODER_TOOLS,
  buildCoderSystemPrompt,
  cleanupWorkspace,
  commitCandidateWorkspace,
  computeSourceHash,
};

/**
 * @typedef {Object} AgenticCoderOptions
 * @property {{ chat: Function }} llm
 * @property {string} requirements
 * @property {Object|null} [spec]
 * @property {Object|null} [taskPlan]
 * @property {Object|null} [layeredPlan]
 * @property {Object|null} [feedback]
 * @property {string} rootDir
 * @property {Array<{path: string, content: string}>} [initialFiles]
 * @property {string|null} [baseCommit]
 * @property {string|null} [baseWorkspace]
 * @property {string|null} [executable]
 * @property {boolean} [useSandbox]
 * @property {Function} [startRuntime]
 * @property {Function|null} [runTests]
 * @property {boolean} [browserSmoke]
 * @property {number} [maxTurns]
 * @property {number} [timeoutMs]
 * @property {number} [attempt]
 * @property {Object|null} [tracer]
 * @property {AbortSignal} [signal]
 * @property {string|Object|null} [projectProfile]
 * @property {(event: Object) => void} [onProgress]
 */

function initTaskStatuses(taskPlan) {
  const statuses = {};
  for (const t of taskPlan?.tasks ?? []) {
    statuses[t.id] = {
      status: 'pending',
      layer: t.cpm?.layer ?? 0,
      commitSha: null,
      writtenFiles: [],
      durationMs: null,
      modelCalls: 0,
      codingRounds: 0,
      changedLoc: null,
    };
  }
  return statuses;
}

/** Attribute exact model calls to a single owning task, or record a shared stage total. */
function attributeStageModelCalls(ctx, taskIds, receiptsBefore) {
  const stageCalls = ctx.receipts.length - receiptsBefore;
  const attribution = taskIds.length === 1
    ? { modelCalls: stageCalls }
    : { modelCalls: null, sharedStageModelCalls: stageCalls };
  for (const tid of taskIds) {
    ctx.taskStatuses[tid] = { ...ctx.taskStatuses[tid], ...attribution };
  }
  return stageCalls;
}

function markCodingRound(ctx, taskIds) {
  for (const tid of taskIds) {
    ctx.taskStatuses[tid] = { ...ctx.taskStatuses[tid], codingRounds: (ctx.taskStatuses[tid]?.codingRounds ?? 0) + 1 };
  }
}

async function buildCoderFailureResult(ctx, error) {
  return {
    status: 'failed',
    workspace: ctx.workspace,
    candidateCommit: null,
    sourceHash: null,
    shellHash: null,
    files: await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile }).catch(() => []),
    summary: '',
    turns: ctx.turns,
    selfChecks: ctx.selfCheckHistory,
    codingChecklists: ctx.codingChecklists,
    toolCalls: ctx.toolLog,
    layerCommits: ctx.layerCommits,
    taskStatuses: ctx.taskStatuses,
    usage: summarizeReceipts(ctx.receipts),
    receipts: ctx.receipts,
    error,
  };
}

function validateCoderOptions(options) {
  const { llm, requirements, rootDir } = options;
  if (!llm || typeof llm.chat !== 'function') throw new Error('runAgenticCoder requires an llm client with chat().');
  if (typeof requirements !== 'string' || !requirements.trim()) throw new Error('requirements text is required.');
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir)) throw new Error('rootDir must be an absolute path.');
}

function buildCoderInputConfig(options) {
  return {
    requirements: options.requirements,
    spec: options.spec ?? null,
    taskPlan: options.taskPlan ?? null,
    layeredPlan: options.layeredPlan ?? null,
    feedback: options.feedback ?? null,
    initialFiles: options.initialFiles ?? [],
    baseCommit: options.baseCommit ?? null,
    baseWorkspace: options.baseWorkspace ?? null,
  };
}

function buildCoderRuntimeConfig(options, executable) {
  const projectProfile = resolveProjectProfile(options.projectProfile);
  return {
    projectProfile,
    executable,
    useSandbox: options.useSandbox ?? Boolean(executable),
    startRuntime: options.startRuntime ?? startWebRuntime,
    runTests: options.runTests ?? null,
    browserSmoke: options.browserSmoke ?? false,
    maxTurns: options.maxTurns ?? 14,
    attempt: options.attempt ?? 1,
    tracer: options.tracer ?? null,
    signal: options.signal,
  };
}

async function createCoderSession(options) {
  validateCoderOptions(options);
  const { llm, rootDir } = options;

  const executable = options.executable === undefined ? defaultSandboxExecutable() : options.executable;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('coding_timeout')), options.timeoutMs ?? 240_000);
  const onAbort = () => controller.abort(options.signal.reason);
  options.signal?.addEventListener('abort', onAbort, { once: true });

  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  const canonicalRoot = await realpath(rootDir);
  const reviewDataDir = options.reviewDataDir ?? canonicalRoot;
  const checklistKnowledge = await readReviewKnowledge(reviewDataDir);
  const workspace = await mkdtemp(path.join(canonicalRoot, 'agentic-candidate-'));
  const receipts = [];
  const taskStatuses = initTaskStatuses(options.taskPlan);
  const onProgress = options.onProgress ?? (() => {});

  const ctx = {
    ...buildCoderInputConfig(options),
    ...buildCoderRuntimeConfig(options, executable),
    timeout,
    onAbort,
    combinedSignal: controller.signal,
    onProgress,
    reviewDataDir,
    checklistKnowledge,
    codingChecklists: [],
    workspace,
    receipts,
    sandbox: null,
    sandboxReady: false,
    toolLog: [],
    selfCheckHistory: [],
    lastSelfCheckHash: null,
    lastSelfCheckPassed: false,
    turns: 0,
    tasksById: new Map((options.taskPlan?.tasks ?? []).map(t => [t.id, t])),
    taskStatuses,
    layerCommits: [],
    gitInitialized: false,
    lastCommittedSha: options.baseCommit ?? null,
    lastShellHash: null,
    emitTaskStatuses() {
      if (Object.keys(taskStatuses).length) {
        onProgress({ phase: 'task_status', taskStatuses: structuredClone(taskStatuses) });
      }
    },
    async wrappedChat(opts) {
      const res = await llm.chat({ ...opts, signal: controller.signal, role: 'coding' });
      if (res.receipt) receipts.push(res.receipt);
      return res;
    },
  };
  ctx.executeSelfCheck = () => executeSelfCheck(ctx);
  ctx.executeIncrementalLayerCheck = () => executeIncrementalLayerCheck(ctx);
  return ctx;
}

function markTasksFailed(ctx, taskIds, startedAt) {
  const durationMs = Date.now() - startedAt;
  for (const tid of taskIds) {
    ctx.taskStatuses[tid] = { ...ctx.taskStatuses[tid], status: 'failed', durationMs };
  }
  ctx.emitTaskStatuses();
}

async function runSingleLayerCoding(ctx) {
  const taskIds = Object.keys(ctx.taskStatuses);
  for (const tid of taskIds) ctx.taskStatuses[tid] = { ...ctx.taskStatuses[tid], status: 'running' };
  markCodingRound(ctx, taskIds);
  ctx.emitTaskStatuses();
  const stageStart = Date.now();
  const receiptsBefore = ctx.receipts.length;
  const outcome = await runCodingStageLoop(ctx, { stageMaxTurns: ctx.maxTurns, requireFullSelfCheck: true, layerContext: null });
  const stageModelCalls = attributeStageModelCalls(ctx, taskIds, receiptsBefore);
  if (!outcome.ok) {
    markTasksFailed(ctx, Object.keys(ctx.taskStatuses), stageStart);
    return { failedResult: await buildCoderFailureResult(ctx, outcome.error), finishSummary: '' };
  }
  const finalFiles = validateWebDeliverySources(
    await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile }),
    { profile: ctx.projectProfile },
  );
  await verifyWebShell({ workspace: ctx.workspace });
  const commitMessage = ctx.attempt > 1
    ? `fix(rework-r${ctx.attempt}): address review and acceptance feedback`
    : 'feat(layer-0): complete single-layer candidate';
  const committed = await commitCandidateWorkspace({
    workspace: ctx.workspace, files: finalFiles, baseCommit: ctx.baseCommit, baseWorkspace: ctx.baseWorkspace,
    commitMessage, appendCommit: false, signal: ctx.combinedSignal,
  });
  ctx.gitInitialized = true;
  ctx.lastCommittedSha = committed.candidateCommit;
  ctx.lastShellHash = committed.shellHash;
  const writtenList = finalFiles.map(f => f.path);
  ctx.layerCommits.push({
    layer: 0, taskIds: Object.keys(ctx.taskStatuses), commitSha: committed.candidateCommit,
    message: commitMessage, fileCount: writtenList.length, durationMs: Date.now() - stageStart, stageModelCalls,
  });
  for (const tid of Object.keys(ctx.taskStatuses)) {
    const taskFiles = (ctx.tasksById.get(tid)?.writePaths ?? []).filter(p => writtenList.includes(p));
    ctx.taskStatuses[tid] = {
      ...ctx.taskStatuses[tid],
      status: 'passed', layer: ctx.taskStatuses[tid].layer ?? 0, commitSha: committed.candidateCommit,
      writtenFiles: taskFiles, durationMs: Date.now() - stageStart,
    };
  }
  ctx.emitTaskStatuses();
  return { failedResult: null, finishSummary: outcome.summary };
}

function buildLayerContextInfo(ctx, rawLayers, idx) {
  const layerDef = rawLayers[idx];
  const isFinalLayer = idx === rawLayers.length - 1;
  const layerTaskIds = layerDef.taskIds;
  const layerTasks = layerTaskIds.map(id => ctx.tasksById.get(id)).filter(Boolean);
  const layerWritePaths = [...new Set(layerTasks.flatMap(t => t.writePaths ?? []))];
  const remainingTaskCount = rawLayers.slice(idx).reduce((count, layer) => count + layer.taskIds.length, 0);
  return { layerDef, idx, totalLayers: rawLayers.length, isFinalLayer, layerTaskIds, layerTasks, layerWritePaths, remainingTaskCount };
}

function buildPreviousLayerSummaries(layerCommits) {
  return (layerCommits || []).map(item => ({
    layer: item.layer,
    taskIds: item.taskIds,
    commitSha: item.commitSha?.slice(0, 8) || null,
    message: item.message,
    fileCount: item.fileCount,
  }));
}

async function executeLayerStageWork(ctx, layerInfo, upstreamLockedFiles, layerStartedAt) {
  const { layerDef, idx, totalLayers, isFinalLayer, layerTaskIds, layerTasks, layerWritePaths, remainingTaskCount } = layerInfo;
  const currentFiles = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile });
  const existingSet = new Set(currentFiles.map(f => f.path));
  const needsModelCall = idx === 0 || layerWritePaths.some(p => !existingSet.has(p)) || (isFinalLayer && !ctx.lastSelfCheckPassed);

  if (needsModelCall) {
    const remainingTurns = ctx.maxTurns - ctx.turns;
    const proportionalTurns = Math.ceil((remainingTurns * Math.max(1, layerTasks.length)) / Math.max(1, remainingTaskCount));
    const layerBudget = isFinalLayer ? remainingTurns : Math.min(remainingTurns, Math.max(3, proportionalTurns));
    markCodingRound(ctx, layerTaskIds);
    const receiptsBefore = ctx.receipts.length;
    const outcome = await runCodingStageLoop(ctx, {
      stageMaxTurns: layerBudget,
      requireFullSelfCheck: isFinalLayer,
      layerContext: {
        layer: layerDef.layer,
        totalLayers,
        isFinalLayer,
        tasks: layerTasks,
        writePaths: layerWritePaths,
        upstreamLockedFiles: [...upstreamLockedFiles],
        previousLayerCommits: buildPreviousLayerSummaries(ctx.layerCommits),
      },
    });
    const stageModelCalls = attributeStageModelCalls(ctx, layerTaskIds, receiptsBefore);
    if (!outcome.ok) {
      markTasksFailed(ctx, layerTaskIds, layerStartedAt);
      return { failedResult: await buildCoderFailureResult(ctx, outcome.error), summary: '' };
    }
    return { failedResult: null, summary: outcome.summary, stageModelCalls };
  }

  ctx.tracer?.log('coding', 'warn', 'layer_preexisting_files', `Layer ${layerDef.layer} 的计划文件已存在，任务 ${layerTaskIds.join(', ')} 复用现有文件并执行验证。`);
  const failedResult = await verifyPreexistingLayer(ctx, layerInfo, currentFiles, layerStartedAt);
  if (!failedResult) {
    for (const tid of layerTaskIds) ctx.taskStatuses[tid].preexistingFilesVerified = true;
  }
  return { failedResult, summary: '', stageModelCalls: 0 };
}

async function verifyPreexistingLayer(ctx, layerInfo, currentFiles, layerStartedAt) {
  const { isFinalLayer, layerDef, layerTaskIds } = layerInfo;
  if (isFinalLayer) {
    const curHash = computeSourceHash(currentFiles, { profile: ctx.projectProfile });
    if (!ctx.lastSelfCheckPassed || ctx.lastSelfCheckHash !== curHash) {
      const checkRes = await ctx.executeSelfCheck();
      if (!checkRes.ok) {
        markTasksFailed(ctx, layerTaskIds, layerStartedAt);
        return buildCoderFailureResult(ctx, checkRes.error || 'Final layer integration self-check failed.');
      }
    }
    return null;
  }

  const layerCheck = await ctx.executeIncrementalLayerCheck();
  if (!layerCheck.ok) {
    markTasksFailed(ctx, layerTaskIds, layerStartedAt);
    return buildCoderFailureResult(ctx, layerCheck.error || `Layer ${layerDef.layer} incremental self-check failed.`);
  }
  return null;
}

async function commitLayerWorkspace(ctx, layerInfo, upstreamLockedFiles, layerStartedAt, stageModelCalls) {
  const { layerDef, isFinalLayer, layerTaskIds } = layerInfo;
  const layerFiles = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile });
  if (isFinalLayer) validateWebDeliverySources(layerFiles, { profile: ctx.projectProfile });
  else validateProjectFiles(layerFiles, { profile: ctx.projectProfile });
  await verifyWebShell({ workspace: ctx.workspace });

  const commitMessage = `feat(layer-${layerDef.layer}): ${layerTaskIds.join(', ')}${isFinalLayer ? ' (integration)' : ''}`;
  const committed = await commitCandidateWorkspace({
    workspace: ctx.workspace, files: layerFiles,
    baseCommit: ctx.gitInitialized ? null : ctx.baseCommit,
    baseWorkspace: ctx.gitInitialized ? null : ctx.baseWorkspace,
    commitMessage, appendCommit: ctx.gitInitialized, signal: ctx.combinedSignal,
  });
  ctx.gitInitialized = true;
  ctx.lastCommittedSha = committed.candidateCommit;
  ctx.lastShellHash = committed.shellHash;

  const writtenList = layerFiles.map(f => f.path);
  for (const p of writtenList) upstreamLockedFiles.add(p);
  const layerDurationMs = Date.now() - layerStartedAt;
  ctx.layerCommits.push({ layer: layerDef.layer, taskIds: layerTaskIds, commitSha: committed.candidateCommit, message: commitMessage, fileCount: writtenList.length, durationMs: layerDurationMs, stageModelCalls });
  for (const tid of layerTaskIds) {
    const taskFiles = (ctx.tasksById.get(tid)?.writePaths ?? []).filter(p => writtenList.includes(p));
    ctx.taskStatuses[tid] = {
      ...ctx.taskStatuses[tid],
      status: 'passed', layer: layerDef.layer, commitSha: committed.candidateCommit, writtenFiles: taskFiles, durationMs: layerDurationMs,
    };
  }
  ctx.emitTaskStatuses();
  ctx.tracer?.log('coding', 'success', 'layer_commit', `Layer ${layerDef.layer} 增量提交完成（${committed.candidateCommit.slice(0, 8)} · ${commitMessage}，共 ${writtenList.length} 文件）。`);
}

async function runLayeredCoding(ctx, rawLayers) {
  const upstreamLockedFiles = new Set();
  let finishSummary = '';
  for (let idx = 0; idx < rawLayers.length; idx += 1) {
    const layerInfo = buildLayerContextInfo(ctx, rawLayers, idx);
    const { layerDef, layerTaskIds, layerWritePaths } = layerInfo;
    const layerStartedAt = Date.now();
    for (const tid of layerTaskIds) {
      ctx.taskStatuses[tid] = {
        ...ctx.taskStatuses[tid],
        status: 'running', layer: layerDef.layer, commitSha: null, writtenFiles: [], durationMs: null,
      };
    }
    ctx.emitTaskStatuses();
    ctx.tracer?.log('coding', 'info', 'layer_start', `增量分层编码 Layer ${layerDef.layer} 启动：任务 ${layerTaskIds.join(', ')}（计划写入：${layerWritePaths.join(', ') || '按需'}）。`);

    const stepRes = await executeLayerStageWork(ctx, layerInfo, upstreamLockedFiles, layerStartedAt);
    if (stepRes.failedResult) return { failedResult: stepRes.failedResult, finishSummary: '' };
    finishSummary = stepRes.summary || finishSummary;

    await commitLayerWorkspace(ctx, layerInfo, upstreamLockedFiles, layerStartedAt, stepRes.stageModelCalls);
  }
  return { failedResult: null, finishSummary };
}

async function prepareCoderWorkspace(ctx) {
  await installWebShell({ workspace: ctx.workspace });
  if (Array.isArray(ctx.initialFiles) && ctx.initialFiles.length) {
    await applyProjectFiles({
      workspace: ctx.workspace,
      files: validateWebDeliverySources(ctx.initialFiles, { profile: ctx.projectProfile }),
      profile: ctx.projectProfile,
    });
  }
  if (ctx.useSandbox && !ctx.runTests) {
    ctx.sandbox = createWindowsSandbox({ executable: ctx.executable });
    await ctx.sandbox.preflight({ workspace: ctx.workspace, signal: ctx.combinedSignal });
    ctx.sandboxReady = true;
  }
}

function resolveCodingLayers(ctx) {
  const layers = ctx.layeredPlan?.layers;
  if (Array.isArray(layers) && layers.length >= 2 && ctx.attempt === 1 && !ctx.feedback) {
    return layers;
  }
  return null;
}

/** Attribute real diff line counts (added + deleted) to each task via its planned write paths. */
async function collectChangedLoc(ctx) {
  if (!ctx.lastCommittedSha) return;
  try {
    const env = {
      ...minimalEnv({ PATH: process.env.PATH || '' }),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    };
    const res = await runProcess('git', [
      '--literal-pathspecs', 'diff', '--numstat', ctx.baseCommit || EMPTY_TREE, ctx.lastCommittedSha,
    ], { cwd: ctx.workspace, env, timeoutMs: 20_000 });
    if (res.exitCode !== 0) return;
    const changedByPath = new Map(res.stdout.split(/\r?\n/u).filter(Boolean).map(line => {
      const [added, deleted, ...rest] = line.split('\t');
      return [rest.join('\t'), (Number(added) || 0) + (Number(deleted) || 0)];
    }));
    for (const [tid, task] of ctx.tasksById) {
      const status = ctx.taskStatuses[tid];
      if (!status) continue;
      const planned = (task.writePaths ?? []).filter(p => changedByPath.has(p));
      const files = planned.length ? planned : (status.writtenFiles ?? []).filter(p => changedByPath.has(p));
      if (!files.length) continue;
      ctx.taskStatuses[tid] = { ...status, changedLoc: files.reduce((sum, p) => sum + changedByPath.get(p), 0) };
    }
    ctx.emitTaskStatuses();
  } catch {
    // Keep changedLoc as null so the PSP report shows 未提供 instead of a fake zero.
  }
}

function buildCoderCompletedResult(ctx, validatedFiles, finishSummary) {
  return {
    status: 'completed',
    workspace: ctx.workspace,
    candidateCommit: ctx.lastCommittedSha,
    sourceHash: computeSourceHash(validatedFiles, { profile: ctx.projectProfile }),
    shellHash: ctx.lastShellHash,
    files: validatedFiles,
    summary: finishSummary,
    turns: ctx.turns,
    selfChecks: ctx.selfCheckHistory,
    codingChecklists: ctx.codingChecklists,
    toolCalls: ctx.toolLog,
    layerCommits: ctx.layerCommits,
    taskStatuses: ctx.taskStatuses,
    usage: summarizeReceipts(ctx.receipts),
    receipts: ctx.receipts,
    error: null,
  };
}

/**
 * Controlled tool-loop Coding Agent operating inside an isolated workspace.
 * @param {AgenticCoderOptions} [options]
 */
export async function runAgenticCoder(options = {}) {
  const ctx = await createCoderSession(options);
  try {
    await prepareCoderWorkspace(ctx);
    const rawLayers = resolveCodingLayers(ctx);
    const { failedResult, finishSummary } = rawLayers
      ? await runLayeredCoding(ctx, rawLayers)
      : await runSingleLayerCoding(ctx);
    if (failedResult) return failedResult;

    await collectChangedLoc(ctx);
    const validatedFiles = validateWebDeliverySources(
      await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile }),
      { profile: ctx.projectProfile },
    );
    return buildCoderCompletedResult(ctx, validatedFiles, finishSummary);
  } catch (cause) {
    return buildCoderFailureResult(ctx, scrubHostPaths(cause?.message ?? 'Coding agent failed unexpectedly.', ctx.workspace));
  } finally {
    clearTimeout(ctx.timeout);
    ctx.signal?.removeEventListener('abort', ctx.onAbort);
  }
}
