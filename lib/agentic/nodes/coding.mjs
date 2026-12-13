import { requirementsContext } from '../requirements-context.mjs';
import { buildHandoffContract } from '../context.mjs';
import { recordUnitArtifacts } from '../coder/stage-loop.mjs';
import { computeSourceHash } from '../coder/workspace.mjs';
import { runAgenticCoder } from '../coder.mjs';
import { markBugTrackerResolvedForRework } from '../acceptance.mjs';
import { renderStaticAuditMarkdown, runStaticAudit } from '../static-audit.mjs';
import { advanceRiskRegister } from '../risk.mjs';
import { allocateCodingBudget, collectDeliveryResult, emitStageSnapshot, finishBoundary } from './context.mjs';

function sessionLog(check) {
  if (!check) return [];
  const status = ok => ok ? '通过' : '失败';
  const rows = ['快速切换账号 ' + status(check.ok) + ' · ' + check.viewport];
  if (check.initialDelayMs) rows.push('首次会话探测延迟 ' + check.initialDelayMs + ' ms');
  for (const [id, result] of Object.entries(check.windows ?? { overlap: check })) {
    const label = id === 'gap' ? '退出后等待旧请求结束再登录' : '退出后立即切换账号';
    const count = (result.delayedReads ?? 0) + (result.returnDelayedReads ?? 0);
    rows.push(label + ' · ' + status(result.ok) + ' · 延迟 ' + count + ' 次旧会话读取');
  }
  if (check.error) rows.push(check.error);
  return rows;
}

function formatSelfCheckRawLog(lastSelf, tests, passed, failed) {
  return [
    `Syntax checked: ${lastSelf.syntax?.checked ?? 0} files`,
    `Unit tests: ${passed} passed / ${failed} failed`,
    lastSelf.smoke ? `Runtime smoke HTTP: ${lastSelf.smoke.status ?? '—'}` : '增量测试未通过，尚未开始最终运行检查。',
    ...sessionLog(lastSelf.sessionSwitch),
    ...(tests.cases ?? []).map(c => (c.skipped ? 'SKIP' : c.passed ? 'PASS' : 'FAIL') + ' ' + c.name + ' ' + c.durationMs + ' ms'),
    ...(tests.failures ?? []).map(f => (f.location ?? f.name) + ' · ' + f.message),
    tests.stderr || '',
  ].join('\n').trim();
}

function buildCodingTestSuiteTrace(coding, lastSelf, attemptNumber) {
  if (!lastSelf) return null;
  const hasUnitTests = coding.files.some(f => /^tests\/.+\.test\.mjs$/u.test(f.path));
  const tests = lastSelf.tests || {};
  const passed = tests.passed ?? 0;
  const failed = tests.failed ?? 0;
  return {
    kind: 'unit_self_check',
    ...(lastSelf.sessionSwitch ? { sessionSwitch: lastSelf.sessionSwitch } : {}),
    scriptArtifact: hasUnitTests ? `unit-tests-r${attemptNumber}.test.mjs` : null,
    passed,
    failed,
    cases: tests.cases ?? [],
    skipped: tests.skipped,
    notRun: tests.skippedCount ?? 0,
    failures: tests.failures ?? [],
    rawLog: formatSelfCheckRawLog(lastSelf, tests, passed, failed),
  };
}

// Carry control names only. Never copy typed values, selectors or credentials
// into a retry. These actions are guidance, not evidence on the next revision.
export function priorSwitchSteps(logs = []) {
  for (const item of logs.slice().reverse()) {
    if (item.category !== 'tool:probe_browser' || !item.detail) continue;
    let probe;
    try { probe = JSON.parse(item.detail); } catch { continue; }
    if (!probe?.sessionSwitch?.ok || !Array.isArray(probe.steps)) continue;
    const actions = probe.steps.filter(s => s?.ok && /^[a-zA-Z][\w-]{0,69}$/u.test(s.target || '')
      && ['click', 'fill', 'select', 'assertText', 'saveAndLogout', 'assertHidden'].includes(s.action));
    if (actions.some(s => s.action === 'saveAndLogout')) return actions.map(s => s.action + ' ' + s.target);
  }
  return [];
}

export function draftFeedback(ctx, coding, last) {
  const prior = ctx.codingDraft?.feedback ?? {};
  return {
    reason: coding.error, probeError: coding.probeError === undefined ? prior.probeError : coding.probeError, lastError: last?.smoke?.error ?? last?.error,
    syntax: last ? last.syntax?.errors : prior.syntax,
    failures: last ? last.tests?.failures : prior.failures,
    previousReview: ctx.reworkFeedback ?? prior.previousReview ?? (prior.blocking ? prior : null),
  };
}

function preserveDraft(ctx, coding, layeredPlan, last) {
  const failedTask = Object.entries(coding.taskStatuses ?? {}).find(([, s]) => s.status === 'failed')?.[0];
  if (coding.files.length && (failedTask || !layeredPlan)) {
    ctx.codingDraft = {
      taskId: layeredPlan ? failedTask : null,
      fromFrozenCandidate: Boolean(ctx.codingDraft?.fromFrozenCandidate || ctx.previousScripts || ctx.attemptNumber > 1),
      planRevision: ctx.taskPlan.planRevision, files: coding.files, sourceHash: computeSourceHash(coding.files),
      scripts: ctx.previousScripts, feedback: draftFeedback(ctx, coding, last),
    };
  }
}

async function handleCodingFailure(ctx, coding, layeredPlan) {
  const last = coding.lastIncrementalCheck ?? coding.selfChecks?.at(-1);
  if (coding.lastIncrementalCheck) recordUnitArtifacts({ tracer: ctx.tracer, attempt: ctx.attemptNumber }, coding.files);
  preserveDraft(ctx, coding, layeredPlan, last);
  ctx.tracer.finishNode('coding', {
    status: 'failed',
    testSuite: last ? buildCodingTestSuiteTrace(coding, last, ctx.attemptNumber) : null,
    summary: `第 ${ctx.attemptNumber} 轮编码未通过自检：${coding.error || 'unknown error'}`,
  });
  ctx.attempts.push({
    attemptId: ctx.attemptId,
    status: 'coding_failed',
    turns: coding.turns,
    candidateCommit: null,
    sourceHash: null,
    lastSelfCheck: coding.selfChecks?.at(-1) ?? null,
    lastIncrementalCheck: coding.lastIncrementalCheck ?? null,
    error: coding.error,
  });
  await emitStageSnapshot(ctx, 'coding');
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
    summary: `第 ${ctx.attemptNumber} 轮编码与自检通过（${coding.turns} Turn，${coding.files.length} 个文件，${audit.metrics.totalSloc} SLOC，单测 ${lastSelf?.tests?.passed ?? 0} 通过），已冻结 Git 提交 ${coding.candidateCommit.slice(0, 8)}。`,
    testSuite: buildCodingTestSuiteTrace(coding, lastSelf, ctx.attemptNumber),
    handoffToNext: buildHandoffContract({
      fromNode: 'coding',
      toNode: 'api_test',
      summary: `冻结候选提交 ${coding.candidateCommit}（${coding.files.length} 文件，SHA-256 ${coding.sourceHash.slice(0, 12)}），只读交接至独立自动化接口测试与端到端集成验收。`,
      artifactHashes: { sourceHash: coding.sourceHash },
      keyDecisions: coding.files.map(f => f.path),
      nextPromptPreview: `独立测试 Agent 将以只读方式读取 ${coding.files.length} 个候选文件获取路由与 data-testid，并严格依据原始需求编写 http.test.mjs 与 browser.test.mjs。`,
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
  const baseChanged = toFiniteNumber(base.changedLoc);
  const changedLoc = toFiniteNumber(status?.changedLoc);
  const add = (left, right) => Number(((left ?? 0) + (right ?? 0)).toFixed(2));
  return {
    modelCalls: add(base.modelCalls, toFiniteNumber(status?.modelCalls)),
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
  if (attemptNumber !== 1) {
    return `第 ${attemptNumber} 轮返工：结合审查阻塞缺陷与失败测试日志定向修复代码。`;
  }
  return ctx.trimmedIteration
    ? '基于上一版成品源码启动增量修改编码与单元自测。'
    : '启动受控工具循环编码 Agent 编写前后端源码与单元测试。';
}

function resolveLayeredPlan(ctx, attemptNumber) {
  const canUseLayers = (!ctx.codingDraft || ctx.codingDraft.taskId) && ctx.template === 'standard'
    && attemptNumber === 1
    && !ctx.trimmedIteration
    && ctx.planSchedule?.layers?.some(layer => layer.taskIds?.length);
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
  if (coding.status === 'completed' && coding.candidateCommit && typeof ctx.onCheckpoint === 'function') {
    ctx.onCheckpoint({
      nodeId: 'coding',
      label: `绿地候选编码提交（第 ${attemptNumber} 轮 · ${coding.files?.length ?? 0} 文件）`,
      gitCommitSha: coding.candidateCommit,
      gitTag: `taskflow/${String(ctx.runId).slice(0, 8)}/coding-r${attemptNumber}`,
    });
  }
}

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const codingNode = {
  id: 'coding',

  shouldRun(ctx) {
    return !ctx.terminalResult && !ctx.lastCoding;
  },

  async run(ctx) {
    const attemptNumber = ctx.attemptNumber;
    ctx.onProgress({ phase: 'coding', attempt: attemptNumber, maxAttempts: ctx.limits.maxCodeAttempts });
    ctx.tracer.startNode('coding', {
      attempt: attemptNumber,
      summary: buildCodingStartSummary(ctx, attemptNumber),
      inputContext: {
        fromNode: attemptNumber === 1 ? 'planning' : 'review',
        planRevision: ctx.taskPlan.planRevision,
        reworkFeedback: ctx.reworkFeedback || null,
        preloadedFiles: ctx.previousFiles.map(f => f.path),
      },
    });

    const codingStartedAt = Date.now();
    const layeredPlan = resolveLayeredPlan(ctx, attemptNumber);
    const budget = allocateCodingBudget(ctx, layeredPlan ? ctx.taskPlan.tasks.length : 0);
    const coding = await runAgenticCoder({
      llm: ctx.guardedLlm('coding'),
      requireUnitTests: true,
      requirements: ctx.effectiveRequirements,
      retryNote: ctx.nodeNotes?.coding,
      priorSteps: ctx.codingDraft || ctx.reworkFeedback ? priorSwitchSteps(ctx.tracer.snapshot().coding?.logs) : [],
      spec: ctx.specResult.spec,
      requirementsBaseline: requirementsContext(ctx.meetingResult),
      taskPlan: ctx.taskPlan,
      layeredPlan,
      increments: layeredPlan ? ctx.increments : null,
      draft: ctx.codingDraft,
      onIncrement: async catalog => {
        ctx.codingDraft = null;
        ctx.increments = catalog;
        await emitStageSnapshot(ctx, 'coding');
      },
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
      ...budget,
      attempt: attemptNumber,
      tracer: ctx.tracer,
      signal: ctx.combinedSignal,
      onProgress: detail => {
        if (detail?.phase === 'task_status' && detail.taskStatuses) {
          ctx.latestTaskStatuses = detail.taskStatuses;
        }
        ctx.onProgress({ phase: 'coding', attempt: attemptNumber, ...detail });
      },
    });
    ctx.lastCodingDurationMs = Date.now() - codingStartedAt;

    recordCodingOutcome(ctx, coding, attemptNumber);
    if (coding.status !== 'completed') {
      return handleCodingFailure(ctx, coding, layeredPlan);
    }
    ctx.codingDraft = null;
    ctx.increments = null;
    finalizeCodingSuccess(ctx, coding);
    return finishBoundary(ctx, 'coding', 'api_test');
  },
};
