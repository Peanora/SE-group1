import { mkdtemp, realpath } from 'node:fs/promises';
import path from 'node:path';
import { reworkScope } from './rework-targets.mjs';
import { activateSliceTests, verifyIncrement, verifySliceHistory } from '../acceptance/incremental.mjs';
import { prepareSliceDesign, repairSpec } from '../slices/design.mjs';
import { freezeScenarios } from '../acceptance/scenarios.mjs';
import { applyProjectFiles } from '../../runtime/project-files.mjs';
import { installWebShell, validateWebDeliverySources } from '../../runtime/web-delivery.mjs';
import { createWindowsSandbox } from '../../runtime/windows-sandbox.mjs';
import { buildHandoffContract } from '../context.mjs';
import { runAgenticCoder } from '../coder.mjs';
import { runCandidateNodeTests } from '../coder/self-check.mjs';
import { runAcceptanceSuiteOnWorkspace } from '../acceptance/runner.mjs';
import { markBugTrackerResolvedForRework } from '../acceptance.mjs';
import { renderStaticAuditMarkdown, runStaticAudit } from '../static-audit.mjs';
import { advanceRiskRegister } from '../risk.mjs';
import { collectDeliveryResult, emitStageSnapshot, jsonPretty } from './context.mjs';
import { blockDesignReview, verifyCurrentDesignReview } from './design-review.mjs';

function formatSelfCheckRawLog(lastSelf, tests, passed, failed) {
  return [
    `Syntax checked: ${lastSelf.syntax?.checked ?? 0} files`,
    `Unit tests: ${passed} passed / ${failed} failed`,
    `Runtime smoke HTTP: ${lastSelf.smoke?.status ?? '—'}`,
    tests.stderr || '',
  ].join('\n').trim();
}

function buildCodingTestSuiteTrace(coding, lastSelf, attemptNumber, recoveryIndex) {
  if (!lastSelf) return null;
  const hasUnitTests = coding.files.some(f => /^tests\/.+\.test\.mjs$/u.test(f.path));
  const tests = lastSelf.tests || {};
  const passed = tests.passed ?? 0;
  const failed = tests.failed ?? 0;
  return {
    kind: 'unit_self_check',
    scriptArtifact: hasUnitTests ? `unit-tests-r${attemptNumber}${recoveryIndex ? '-recovery-' + recoveryIndex : ''}.test.mjs` : null,
    passed,
    failed,
    cases: [],
    failures: tests.failures ?? [],
    rawLog: formatSelfCheckRawLog(lastSelf, tests, passed, failed),
  };
}

function canAutoRecoverPartialCoding(ctx, coding) {
  if (ctx.stopOnFirstFailure || ctx.combinedSignal.aborted || coding.scenarioFailure || coding.designFailure) return false;
  if ((ctx.codingRecoveryRetries ?? 0) >= 2) return false;
  if (/budget_exceeded|maxTotalCalls|模型调用上限/iu.test(coding.error ?? '')) return false;
  const failedIds = coding.recoveryState?.failedTaskIds ?? [];
  const hasPassed = Object.values(coding.taskLedger ?? {}).some(entry => entry.status === 'passed');
  return hasPassed && failedIds.length > 0;
}

function handlePartialCodingRecovery(ctx, coding) {
  ctx.codingRecoveryRetries = (ctx.codingRecoveryRetries ?? 0) + 1;
  ctx.partialCodingRecoveryPending = true;
  const passedIds = Object.values(coding.taskLedger ?? {}).filter(entry => entry.status === 'passed').map(entry => entry.taskId);
  const failedIds = coding.recoveryState?.failedTaskIds ?? [];
  const downstreamIds = coding.recoveryState?.affectedDownstreamTaskIds ?? [];
  ctx.tracer.log(
    'coding',
    'warn',
    'task_recovery',
    `保留已通过任务（${passedIds.join(', ')}），下一轮仅重跑失败任务（${failedIds.join(', ')}）及受影响下游（${downstreamIds.join(', ') || '无'}）：${coding.error || 'partial failure'}`,
  );
  ctx.tracer.finishNode('coding', {
    status: 'failed',
    summary: `${ctx.codingAttemptLabel} · 第 ${ctx.attemptNumber} 轮部分任务失败（恢复 ${ctx.codingRecoveryRetries}/2），将保留 ${passedIds.length} 项已通过任务并定向恢复（${failedIds.join(', ')}）：${coding.error || 'unknown error'}`,
  });
  ctx.attempts.push({
    attemptId: `${ctx.attemptId}-recovery-${ctx.codingRecoveryRetries}`,
    status: 'coding_partial_recovery',
    turns: coding.turns,
    candidateCommit: coding.recoveryState?.lastCommittedSha ?? null,
    sourceHash: null,
    lastSelfCheck: coding.selfChecks?.at(-1) ?? null,
    preservedTaskIds: passedIds,
    failedTaskIds: failedIds,
    affectedDownstreamTaskIds: downstreamIds,
    error: coding.error,
  });
  return ctx;
}

function handleCodingFailure(ctx, coding) {
  const step = coding.designFailure ? '切片详细设计未通过' : coding.scenarioFailure ? '切片独立测试未通过' : '编码或自检未通过';
  ctx.tracer.finishNode('coding', {
    status: 'failed',
    summary: `${ctx.codingAttemptLabel} · 第 ${ctx.attemptNumber} 轮${step}，${coding.error || 'unknown error'}`,
  });
  ctx.attempts.push({
    attemptId: ctx.attemptId,
    status: 'coding_failed',
    turns: coding.turns,
    candidateCommit: null,
    sourceHash: coding.scenarioFailure?.sourceHash ?? null,
    ...(coding.scenarioFailure && { frozenChecks: coding.scenarioFailure }),
    lastSelfCheck: coding.selfChecks?.at(-1) ?? null,
    error: coding.error,
  });
  ctx.terminalResult = collectDeliveryResult(ctx, {
    status: 'failed',
    phase: 'coding',
    delivery: null,
    releaseVerification: null,
    zipBytes: null,
    error: coding.error || 'Coding agent failed to produce a working candidate.',
  });
  return ctx;
}

function finalizeCodingSuccess(ctx, coding) {
  const lastSelf = coding.selfChecks?.at(-1);
  ctx.lastSelf = lastSelf ?? null;
  const audit = runStaticAudit(coding.files);
  ctx.lastStaticAudit = audit;
  ctx.tracer.registerArtifact({
    nodeId: 'coding',
    name: `static-check-report-r${ctx.attemptNumber}.md`,
    title: `静态代码规范与安全扫描报告（第 ${ctx.attemptNumber} 轮）`,
    stageId: 'export',
    kind: 'markdown',
    content: renderStaticAuditMarkdown(audit, { attempt: ctx.attemptNumber }),
  });
  ctx.tracer.log(
    'coding',
    audit.passed ? 'success' : 'warn',
    'static_audit',
    `静态规范扫描完成：${audit.metrics.totalFiles} 文件 / ${audit.metrics.totalSloc} SLOC（${audit.metrics.kloc} KLOC），严重违规 ${audit.errorCount} 项、警示 ${audit.warnCount} 项。`,
  );
  if (ctx.attemptNumber > 1 && ctx.bugTracker.length > 0) {
    ctx.bugTracker = markBugTrackerResolvedForRework(ctx.bugTracker, ctx.attemptNumber);
  }
  ctx.tracer.finishNode('coding', {
    status: 'passed',
    summary: `${ctx.codingAttemptLabel} · 第 ${ctx.attemptNumber} 轮编码与自检通过（${coding.turns} Turn，${coding.files.length} 个文件，${audit.metrics.totalSloc} SLOC，单测 ${lastSelf?.tests?.passed ?? 0} 通过），已冻结 Git 提交 ${coding.candidateCommit.slice(0, 8)}。`,
    testSuite: buildCodingTestSuiteTrace(coding, lastSelf, ctx.attemptNumber, ctx.codingRecoveryRetries),
    handoffToNext: buildHandoffContract({
      fromNode: 'coding',
      toNode: 'api_test',
      summary: `冻结候选提交 ${coding.candidateCommit}（${coding.files.length} 文件，SHA-256 ${coding.sourceHash.slice(0, 12)}），只读交接至独立自动化接口测试与端到端集成验收。`,
      artifactHashes: { sourceHash: coding.sourceHash },
      keyDecisions: coding.files.map(f => f.path),
      nextPromptPreview: ctx.sliceTests ? '使用已冻结的独立切片测试，在交付版本上回归。' : `独立测试 Agent 将以只读方式读取 ${coding.files.length} 个候选文件获取路由与 data-testid，并严格依据原始需求编写 http.test.mjs 与 browser.test.mjs。`,
    }),
  });
  return ctx;
}

const toFiniteNumber = value => {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
};

/** Merge one attempt's measured values into the accumulated per-task actuals. */
function mergeTaskActual(previous, status) {
  const base = previous ?? { modelCalls: 0, codingRounds: 0, changedLoc: null };
  const baseModelCalls = toFiniteNumber(base.modelCalls);
  const modelCalls = toFiniteNumber(status?.modelCalls);
  const baseChanged = toFiniteNumber(base.changedLoc);
  const changedLoc = toFiniteNumber(status?.changedLoc);
  const add = (left, right) => Number(((left ?? 0) + (right ?? 0)).toFixed(2));
  return {
    modelCalls: baseModelCalls === null || modelCalls === null ? null : add(baseModelCalls, modelCalls),
    codingRounds: add(base.codingRounds, toFiniteNumber(status?.codingRounds)),
    changedLoc: baseChanged === null && changedLoc === null ? null : (baseChanged ?? 0) + (changedLoc ?? 0),
  };
}

/** Accumulate per-task measured actuals across coding attempts (rework rounds). */
function mergeTaskActuals(previous = {}, statuses = {}) {
  return Object.fromEntries(
    Object.entries(statuses ?? {}).map(([taskId, status]) => [taskId, mergeTaskActual(previous[taskId], status)]),
  );
}

function buildCodingStartSummary(ctx, attemptNumber) {
  if (ctx.codingRecoveryState) {
    return `第 ${attemptNumber} 轮部分切片恢复（保留已通过任务，仅重跑失败与受影响下游切片）。`;
  }
  if (attemptNumber !== 1) {
    return `第 ${attemptNumber} 轮返工：结合审查阻塞缺陷与失败测试日志定向修复代码。`;
  }
  return ctx.trimmedIteration
    ? '基于上一版成品源码启动增量修改编码与单元自测。'
    : '启动受控工具循环编码 Agent 编写前后端源码与单元测试。';
}

function resolveLayeredPlan(ctx, attemptNumber) {
  const recoveringLayers = ctx.codingRecoveryState?.layeredPlan ?? Boolean(ctx.codingRecoveryState);
  const canUseLayers = (recoveringLayers
    || (ctx.useLayeredCoding && attemptNumber === 1 && !ctx.trimmedIteration))
    && ctx.planSchedule?.layers?.length >= 2;
  return canUseLayers ? { layers: ctx.planSchedule.layers } : null;
}

function recordCodingOutcome(ctx, coding, attemptNumber) {
  ctx.lastCoding = coding;
  if (ctx.designReview) {
    ctx.riskRegister = advanceRiskRegister({
      previous: ctx.riskRegister,
      phase: 'rework',
      reworkRounds: Math.max(0, attemptNumber - 1),
      at: new Date().toISOString(),
    });
  }
  if (coding.taskStatuses) ctx.latestTaskStatuses = coding.taskStatuses;
  ctx.taskActuals = mergeTaskActuals(ctx.taskActuals, coding.taskStatuses);
  if (Array.isArray(coding.layerCommits) && coding.layerCommits.length) {
    ctx.allLayerCommits = [...ctx.allLayerCommits, ...coding.layerCommits];
  }
  if (coding.workspace) ctx.workspacesToClean.push(coding.workspace);
  if (coding.recoveryState?.candidateBundle) {
    ctx.codingBundleDirs = [...(ctx.codingBundleDirs ?? []), path.dirname(coding.recoveryState.candidateBundle)];
  }
  if (coding.status === 'completed' && coding.candidateCommit && typeof ctx.onCheckpoint === 'function') {
    ctx.onCheckpoint({
      nodeId: 'coding',
      label: `绿地候选编码提交（第 ${attemptNumber} 轮 · ${coding.files?.length ?? 0} 文件）`,
      gitCommitSha: coding.candidateCommit,
      gitTag: `taskflow/${String(ctx.runId).slice(0, 8)}/coding-r${attemptNumber}`,
    });
  }
}

function isExcusedRegression(failure, updatedExpectations) {
  if (!updatedExpectations.length) return false;
  const hay = `${failure.file || ''} ${failure.name || ''}`.toLowerCase();
  return updatedExpectations.some(exp => {
    const token = String(exp || '').trim().toLowerCase();
    return token && hay.includes(token);
  });
}

async function runLockedUnitRegression(ctx, coding, baseline) {
  if (!baseline.unitTests.length) return { status: 'skipped', passed: 0, failed: 0, failures: [] };
  const canonicalRoot = await realpath(ctx.rootDir);
  const regDir = await mkdtemp(path.join(canonicalRoot, 'agentic-regression-'));
  ctx.workspacesToClean.push(regDir);
  await installWebShell({ workspace: regDir });
  const baselinePaths = new Set(baseline.unitTests.map(f => f.path));
  const mergedFiles = [
    ...coding.files.filter(f => !baselinePaths.has(f.path)),
    ...baseline.unitTests,
  ];
  const profile = ctx.projectProfile;
  await applyProjectFiles({ workspace: regDir, files: validateWebDeliverySources(mergedFiles, { profile }), profile });
  if (ctx.runTests) {
    return ctx.runTests({ workspace: regDir, files: mergedFiles, signal: ctx.combinedSignal });
  }
  let sandbox = null;
  if (ctx.useSandbox) {
    sandbox = createWindowsSandbox({ executable: ctx.executable });
    await sandbox.preflight({ workspace: regDir, signal: ctx.combinedSignal });
  }
  return runCandidateNodeTests({ workspace: regDir, files: mergedFiles, sandbox, signal: ctx.combinedSignal });
}

async function runLockedHttpRegression(ctx, coding, baseline) {
  if (!baseline.httpTestCode) return { status: 'skipped', passed: 0, failed: 0, failures: [] };
  const dummyBrowser = 'import test from "node:test"; test("noop", () => {});\n';
  const suite = await runAcceptanceSuiteOnWorkspace({
    workspace: coding.workspace,
    httpTestCode: baseline.httpTestCode,
    browserTestCode: baseline.browserTestCode || dummyBrowser,
    executable: ctx.executable,
    startRuntime: ctx.startRuntime,
    ...(ctx.launchBrowser ? { launchBrowser: ctx.launchBrowser } : {}),
    runBrowser: false,
    signal: ctx.combinedSignal,
  });
  return {
    status: suite.http?.ok ? 'passed' : 'failed',
    passed: suite.http?.passed ?? 0,
    failed: suite.http?.failed ?? 0,
    failures: (suite.http?.failures ?? []).map(f => ({ file: 'delivery/acceptance/http.test.mjs', name: f.name, message: f.message })),
  };
}

function buildRegressionCheckSummary(unit, http, baseline, updatedExpectations) {
  const allFailures = [
    ...(unit.failures ?? []).map(f => ({ suite: 'unit', ...f })),
    ...(http.failures ?? []).map(f => ({ suite: 'http', ...f })),
  ];
  const excusedCases = [];
  const failedCases = [];
  for (const failure of allFailures) {
    if (isExcusedRegression(failure, updatedExpectations)) excusedCases.push(failure);
    else failedCases.push(failure);
  }
  const regressionDetected = failedCases.length > 0;
  return {
    status: regressionDetected ? 'failed' : 'passed',
    baselineStatus: 'locked',
    regressionDetected,
    unit: { passed: unit.passed ?? 0, failed: unit.failed ?? 0, status: unit.status ?? (unit.ok ? 'passed' : 'failed') },
    http: baseline.httpTestCode ? { passed: http.passed ?? 0, failed: http.failed ?? 0, status: http.status } : null,
    failedCases,
    excusedCases,
  };
}

export async function verifyIterationRegressionBaseline(ctx, coding) {
  if (!ctx.trimmedIteration && !ctx.regressionBaseline) return { ok: true, check: null };
  const baseline = ctx.regressionBaseline;
  if (!baseline || baseline.status !== 'locked') {
    const check = {
      status: 'not_provided',
      baselineStatus: 'not_provided',
      regressionDetected: false,
      unit: null,
      http: null,
      failedCases: [],
      excusedCases: [],
      reason: '上一版交付未提供可锁定的单元测试或验收脚本，回归基线标注为 not_provided（不伪装通过）。',
    };
    ctx.lastRegressionCheck = check;
    ctx.tracer.log('coding', 'info', 'regression_baseline', check.reason);
    return { ok: true, check };
  }

  const unit = await runLockedUnitRegression(ctx, coding, baseline);
  const http = await runLockedHttpRegression(ctx, coding, baseline);
  const check = buildRegressionCheckSummary(unit, http, baseline, ctx.changeImpact?.updatedRegressionExpectations ?? []);
  ctx.lastRegressionCheck = check;
  ctx.tracer.registerArtifact({
    nodeId: 'coding',
    name: `regression-baseline-report-r${ctx.attemptNumber}.json`,
    title: `旧版回归基线核验报告（第 ${ctx.attemptNumber} 轮）`,
    stageId: 'export',
    kind: 'json',
    content: jsonPretty(check),
  });
  ctx.tracer.log(
    'coding',
    check.regressionDetected ? 'error' : 'success',
    'regression_baseline',
    check.regressionDetected
      ? `回归基线拦截：检测到 ${check.failedCases.length} 项未声明的一期回归破坏（${check.failedCases.map(f => f.name).join(', ')}）。`
      : `旧版回归基线通过（单测 ${check.unit.passed} 通过，豁免 ${check.excusedCases.length} 项）。`,
  );
  return { ok: !check.regressionDetected, check };
}

function handleRegressionFailure(ctx, coding, check) {
  const names = check.failedCases.map(f => `${f.name}: ${f.message || 'failed'}`).join('; ');
  const errorMessage = `迭代回归基线失败（检测到一期功能退化）：${names}`;
  ctx.lastCoding = { ...coding, status: 'regression_failed', error: errorMessage };
  ctx.tracer.finishNode('coding', { status: 'failed', summary: errorMessage });
  ctx.attempts.push({
    attemptId: ctx.attemptId,
    status: 'regression_failed',
    regressionDetected: true,
    turns: coding.turns,
    candidateCommit: coding.candidateCommit,
    sourceHash: coding.sourceHash,
    lastSelfCheck: coding.selfChecks?.at(-1) ?? null,
    regressionCheck: check,
    error: errorMessage,
  });
  if (ctx.attemptNumber >= ctx.limits.maxCodeAttempts) {
    ctx.terminalResult = collectDeliveryResult(ctx, {
      status: 'failed',
      phase: 'coding',
      regressionDetected: true,
      regressionCheck: check,
      delivery: null,
      releaseVerification: null,
      zipBytes: null,
      error: errorMessage,
    });
    return ctx;
  }
  ctx.previousFiles = coding.files;
  ctx.previousCommit = coding.candidateCommit;
  ctx.previousWorkspace = coding.workspace;
  ctx.reworkFeedback = {
    mode: 'regression_fix',
    attempt: ctx.attemptNumber,
    changeImpact: ctx.changeImpact ?? null,
    regressionFailures: check.failedCases,
    guidance: 'Your iteration broke locked Phase-1 regression baseline tests. Restore all broken Phase-1 behavior without weakening tests.',
  };
  return ctx;
}

export async function hydrateResumedCoding(ctx) {
  const snap = ctx.resumedCodingSnapshot;
  ctx.resumedCodingSnapshot = null;
  const canonicalRoot = await realpath(ctx.rootDir);
  const workspace = await mkdtemp(path.join(canonicalRoot, 'agentic-resumed-'));
  ctx.workspacesToClean.push(workspace);
  await installWebShell({ workspace });
  const profile = ctx.projectProfile;
  await applyProjectFiles({ workspace, files: validateWebDeliverySources(snap.files, { profile }), profile });
  ctx.lastCoding = { ...snap, workspace };
  activateSliceTests(ctx, ctx.lastCoding);
  ctx.lastSelf = snap.selfChecks?.at(-1) ?? null;
  return ctx;
}

export async function runReviewItemCoder(ctx, item, scope) {
  const parent = ctx.lastCoding;
  const result = await runAgenticCoder({
    llm: ctx.guardedLlm('coding'),
    requirements: ctx.effectiveRequirements,
    spec: repairSpec(ctx, [scope.taskId]),
    projectProfile: ctx.projectProfile,
    allowedWritePaths: scope.allowedWritePaths,
    feedback: {
      routedBy: 'review', blockingIssues: [{ ...item, evidence: scope.evidence }],
      affectedTaskIds: [scope.taskId], affectedFiles: scope.allowedWritePaths,
      httpFailures: item.reproduction.failures.http ?? [],
      browserFailures: item.reproduction.failures.browserSuite ?? [],
    },
    rootDir: ctx.rootDir, initialFiles: parent.files, baseCommit: parent.candidateCommit, baseWorkspace: parent.workspace,
    executable: ctx.executable, useSandbox: ctx.useSandbox, startRuntime: ctx.startRuntime,
    runTests: ctx.runTests, browserSmoke: ctx.runBrowser, maxTurns: ctx.limits.maxCoderTurnsPerAttempt,
    timeoutMs: ctx.limits.timeoutMs, attempt: ctx.attemptNumber, signal: ctx.combinedSignal,
    tracer: ctx.tracer,
  });
  if (result.workspace) ctx.workspacesToClean.push(result.workspace);
  return result;
}

function incrementalOptions(ctx, attemptNumber) {
  const incremental = isVerticalSliceRun(ctx, attemptNumber) && (ctx.runApiTest || ctx.runE2eTest);
  return {
    stopOnFirstFailure: ctx.stopOnFirstFailure,
    ...(incremental && {
      ...(ctx.specResult.spec.sliceOutline && { prepareSlice: slice => prepareSliceDesign(ctx, slice) }),
      repairClient: () => ctx.guardedLlm('repair'),
      verifyIncrement: slice => verifyIncrement(ctx, slice),
      verifyHistory: (units, entries) => verifySliceHistory(ctx, units, entries),
    }),
    ...directReworkScope(ctx, attemptNumber),
    scenarios: ctx.sliceTests?.flatMap(unit => unit.api) ?? (ctx.runApiTest ? freezeScenarios(ctx.testCases, ctx.specResult.spec.apiContract) : []),
    recoveryIndex: ctx.codingRecoveryRetries ?? 0,
  };
}

function directReworkScope(ctx, attemptNumber) {
  const feedback = ctx.reworkFeedback;
  if (attemptNumber <= 1 || ctx.codingRecoveryState || !['api_test', 'e2e_test', 'review'].includes(feedback?.routedBy)) return {};
  if (ctx.taskPlan?.planningPolicy !== 'vertical_slices') return {};
  const scope = reworkScope(ctx.taskPlan.tasks, feedback);
  if (ctx.sliceBaseline) {
    scope.allowedWritePaths = scope.allowedWritePaths.filter(path => feedback.affectedFiles.includes(path) && /^(src|public)\//u.test(path));
    if (!scope.allowedWritePaths.length) throw new Error('No verified implementation target for slice repair.');
  }
  ctx.tracer.log('coding', 'info', 'rework_scope', '返工范围与受影响任务', JSON.stringify(scope));
  return scope;
}

function isVerticalSliceRun(ctx, attemptNumber) {
  return ctx.taskPlan?.planningPolicy === 'vertical_slices'
    && (Boolean(ctx.codingRecoveryState) || (attemptNumber === 1 && !ctx.reworkFeedback));
}

function describeCodingMode(verticalSlices, layeredPlan) {
  if (verticalSlices) return 'Vertical business slices';
  return layeredPlan ? '多 Dev 并行子工作流' : '单 Dev 直连编码';
}

async function checkpointSlice(ctx, state) {
  ctx.codingRecoveryState = state;
  const bundleDir = path.dirname(state.candidateBundle);
  ctx.codingBundleDirs = [...new Set([...(ctx.codingBundleDirs ?? []), bundleDir])];
  await emitStageSnapshot({ ...ctx, lastCoding: null }, 'coding');
}

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const codingNode = {
  id: 'coding',

  shouldRun(ctx) {
    if (ctx.terminalResult) return false;
    if (ctx.resumedCodingSnapshot) return false;
    return true;
  },

  async onSkip(ctx) {
    if (ctx.resumedCodingSnapshot) {
      return hydrateResumedCoding(ctx);
    }
    return ctx;
  },

  async run(ctx) {
    if (!ctx.resumedCodingSnapshot) {
      const gate = verifyCurrentDesignReview(ctx);
      if (!gate.ok) return blockDesignReview(ctx, gate.error);
    }
    const attemptNumber = ctx.attemptNumber;
    const layeredPlan = resolveLayeredPlan(ctx, attemptNumber);
    const verticalSlices = isVerticalSliceRun(ctx, attemptNumber);
    if (verticalSlices) ctx.actualCodingMode = 'vertical_slices';
    ctx.codingAttemptLabel = describeCodingMode(verticalSlices, layeredPlan);
    ctx.onProgress({ phase: 'coding', attempt: attemptNumber, maxAttempts: ctx.limits.maxCodeAttempts });
    ctx.tracer.startNode('coding', {
      attempt: attemptNumber,
      summary: `${ctx.codingAttemptLabel} · ${buildCodingStartSummary(ctx, attemptNumber)}`,
      inputContext: {
        fromNode: attemptNumber === 1 ? (ctx.changeImpact ? 'change_impact' : 'planning') : (ctx.reworkFeedback?.routedBy ?? 'coding'),
        planRevision: ctx.taskPlan?.planRevision ?? null,
        reworkFeedback: ctx.reworkFeedback || null,
        preloadedFiles: ctx.previousFiles.map(f => f.path),
      },
    });

    const codingStartedAt = Date.now();
    const coding = await runAgenticCoder({
      llm: ctx.guardedLlm('coding'),
      requirements: ctx.effectiveRequirements,
      spec: repairSpec(ctx),
      taskPlan: ctx.taskPlan,
      projectProfile: ctx.projectProfile,
      layeredPlan,
      taskRecoveryState: ctx.codingRecoveryState,
      ...incrementalOptions(ctx, attemptNumber),
      persistenceDir: ctx.codingPersistenceDir,
      enableParallelSubWorkflows: ctx.enableParallelSubWorkflows,
      maxParallelWorkers: ctx.maxParallelWorkers,
      feedback: ctx.reworkFeedback,
      rootDir: ctx.rootDir,
      initialFiles: ctx.previousFiles,
      baseCommit: ctx.previousCommit,
      baseWorkspace: ctx.previousWorkspace,
      executable: ctx.executable,
      useSandbox: ctx.useSandbox,
      startRuntime: ctx.startRuntime,
      runTests: ctx.runTests,
      browserSmoke: ctx.runBrowser,
      maxTurns: ctx.limits.maxCoderTurnsPerAttempt,
      timeoutMs: ctx.limits.timeoutMs,
      attempt: attemptNumber,
      tracer: ctx.tracer,
      signal: ctx.combinedSignal,
      onSliceCheckpoint: state => checkpointSlice(ctx, state),
      onProgress: detail => {
        if (detail?.phase === 'task_status' && detail.taskStatuses) {
          ctx.latestTaskStatuses = detail.taskStatuses;
        }
        ctx.onProgress({ phase: 'coding', attempt: attemptNumber, ...detail });
      },
    });
    ctx.lastCodingDurationMs = Date.now() - codingStartedAt;

    recordCodingOutcome(ctx, coding, attemptNumber);
    ctx.codingRecoveryState = null;
    if (coding.status !== 'completed') {
      ctx.codingRecoveryState = coding.recoveryState && {
        ...coding.recoveryState, layeredPlan: Boolean(layeredPlan),
      };
      if (canAutoRecoverPartialCoding(ctx, coding)) {
        handlePartialCodingRecovery(ctx, coding);
      } else {
        handleCodingFailure(ctx, coding);
      }
      await emitStageSnapshot(ctx, 'coding');
      return ctx;
    }

    const regressionOutcome = await verifyIterationRegressionBaseline(ctx, coding);
    if (!regressionOutcome.ok) {
      handleRegressionFailure(ctx, coding, regressionOutcome.check);
      await emitStageSnapshot(ctx, 'coding');
      return ctx;
    }

    activateSliceTests(ctx, coding);
    finalizeCodingSuccess(ctx, coding);
    await emitStageSnapshot(ctx, 'coding');
    return ctx;
  },
};
