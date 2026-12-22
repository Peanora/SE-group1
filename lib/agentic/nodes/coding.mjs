import { createHash } from 'node:crypto';
import { buildSelfImprovingPromptFeedback } from '../memory/self-improving-loop.mjs';
import { planDraftRecovery, recordDecision } from '../workflow/recovery.mjs';
import { verificationScope } from './verification-plan.mjs';
import { requirementsContext } from '../requirements-context.mjs';
import { buildHandoffContract } from '../context.mjs';
import { recordUnitArtifacts } from '../coder/stage-loop.mjs';
import { computeSourceHash } from '../coder/workspace.mjs';
import { runAgenticCoder } from '../coder.mjs';
import { markBugTrackerResolvedForRework } from '../acceptance.mjs';
import { authorBrowserTestsDirect } from '../acceptance/playwright-direct.mjs';
import { planScriptBatches } from '../acceptance/batches.mjs';
import { launchEdgeBrowser } from '../acceptance/runner.mjs';
import { validateWebDeliverySources } from '../../runtime/web-delivery.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { renderStaticAuditMarkdown, runStaticAudit, staticBlockers } from '../static-audit.mjs';
import { advanceRiskRegister } from '../risk.mjs';
import {
  allocateCodingBudget,
  collectDeliveryResult,
  emitStageSnapshot,
  finishBoundary,
  pauseAtSafeBoundary,
} from './context.mjs';

function formatSelfCheckRawLog(lastSelf, tests, passed, failed) {
  return [
    `Syntax checked: ${lastSelf.syntax?.checked ?? 0} files`,
    `Unit tests: ${passed} passed / ${failed} failed`,
    lastSelf.smoke ? `Runtime smoke HTTP: ${lastSelf.smoke.status ?? '—'}` : '增量测试未通过，尚未开始最终运行检查。',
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

function priorReview(ctx, prior) {
  return ctx.reworkFeedback ?? prior.previousReview ?? (prior.blocking || prior.blockingIssues || prior.reviewGaps ? prior : null);
}

export function draftFeedback(ctx, coding, last) {
  const prior = ctx.codingDraft?.feedback ?? {};
  return {
    reason: coding.error, probeError: coding.probeError === undefined ? prior.probeError : coding.probeError, lastError: last?.smoke?.error ?? last?.error,
    syntax: last ? last.syntax?.errors : prior.syntax,
    failures: last ? last.tests?.failures : prior.failures,
    staticBlockers: coding.staticBlockers ?? prior.staticBlockers,
    previousReview: priorReview(ctx, prior),
  };
}

const AUTO_REWORK_CODING_ERROR_RE = /^(?:Coding agent stalled:|Coding agent made no code or check progress|Coding agent stopped calling tools|Coding agent reached turn budget|probe_browser:|.+ did not submit a verified change)/u;

function resolveDraftTaskId(taskStatuses, force) {
  const entries = Object.entries(taskStatuses ?? {});
  const failed = entries.find(([, s]) => s.status === 'failed')?.[0] ?? null;
  if (failed || !force) return failed;
  return entries.find(([, s]) => s.status === 'running')?.[0] ?? null;
}

function preserveDraft(ctx, coding, layeredPlan, last, { force = false } = {}) {
  const activeTask = resolveDraftTaskId(coding.taskStatuses, force);
  if (!coding.files.length || (!force && !activeTask && layeredPlan)) return;
  ctx.codingDraft = {
    taskId: layeredPlan ? activeTask : null,
    fromFrozenCandidate: Boolean(coding.candidateCommit || ctx.codingDraft?.fromFrozenCandidate || ctx.previousScripts || ctx.attemptNumber > 1),
    planRevision: ctx.taskPlan.planRevision,
    files: coding.files,
    sourceHash: computeSourceHash(coding.files, ctx.stackProfile?.isLegacyNodeWeb ? null : ctx.stackProfile?.filePolicy),
    scripts: ctx.previousScripts,
    feedback: draftFeedback(ctx, coding, last),
  };
}

function isFinalLayeredTask(layeredPlan, taskId) {
  const lastLayer = layeredPlan?.layers?.at(-1);
  return Boolean(taskId && lastLayer?.taskIds?.at(-1) === taskId);
}

function canAutoReworkCodingFailure(ctx, coding, layeredPlan) {
  if (ctx.combinedSignal?.aborted || ctx.isPauseRequested?.()) return false;
  if (ctx.attemptNumber >= ctx.limits.maxCodeAttempts) return false;
  if (!ctx.codingDraft?.files?.length) return false;
  if (!coding.staticBlockers?.length && !AUTO_REWORK_CODING_ERROR_RE.test(String(coding.error || ''))) return false;
  if (layeredPlan && !isFinalLayeredTask(layeredPlan, ctx.codingDraft.taskId)) return false;
  return true;
}

async function handleCodingPaused(ctx, coding, layeredPlan) {
  const last = coding.lastIncrementalCheck ?? coding.selfChecks?.at(-1);
  if (!ctx.stageState) preserveDraft(ctx, coding, layeredPlan, last, { force: true });
  ctx.lastCoding = null;
  ctx.tracer.log(
    'coding',
    'warn',
    'coding_paused',
    `第 ${ctx.attemptNumber} 轮编码已响应暂停请求，保留 ${coding.files?.length ?? 0} 个草稿文件并停在安全检查点。`,
  );
  await emitStageSnapshot(ctx, 'coding');
  ctx.terminalResult = pauseAtSafeBoundary(ctx, 'coding');
  return ctx;
}

function codingFailureDecision(ctx, coding, layeredPlan) {
  return ctx.stagePolicy?.failFast || ctx.stageState?.status === 'stopped'
    ? { action: 'stop', reason: coding.error || '阶段调度已停止' }
    : planDraftRecovery(ctx, coding, canAutoReworkCodingFailure(ctx, coding, layeredPlan));
}

function codingFailureSummary(attempt, last, error) {
  const reason = last?.ok ? '中断，最后一次自检通过' : last ? '未通过自检' : '中断，尚无自检结果';
  return `第 ${attempt} 轮编码${reason}。${error || '原因待核查'}`;
}

async function handleCodingFailure(ctx, coding, layeredPlan) {
  const last = coding.lastIncrementalCheck ?? coding.selfChecks?.at(-1);
  if (coding.lastIncrementalCheck) recordUnitArtifacts({ tracer: ctx.tracer, attempt: ctx.attemptNumber }, coding.files);
  if (!ctx.stageState || ctx.stageState.status === 'completed') preserveDraft(ctx, coding, layeredPlan, last);
  ctx.tracer.finishNode('coding', {
    status: 'failed',
    testSuite: last ? buildCodingTestSuiteTrace(coding, last, ctx.attemptNumber) : null,
    summary: codingFailureSummary(ctx.attemptNumber, last, coding.error),
  });
  ctx.attempts.push({
    attemptId: ctx.attemptId,
    status: 'coding_failed',
    turns: coding.turns,
    candidateCommit: coding.candidateCommit ?? null,
    sourceHash: coding.sourceHash ?? null,
    lastSelfCheck: coding.selfChecks?.at(-1) ?? null,
    lastIncrementalCheck: coding.lastIncrementalCheck ?? null,
    error: coding.error,
  });
  const decision = codingFailureDecision(ctx, coding, layeredPlan);
  recordDecision(ctx, 'coding', decision, coding);
  await emitStageSnapshot(ctx, 'coding');
  if (decision.action === 'repair_draft') {
    ctx.tracer.log(
      'coding',
      'warn',
      'coding_auto_rework',
      `第 ${ctx.attemptNumber}/${ctx.limits.maxCodeAttempts} 轮编码未完成，已保留 ${ctx.codingDraft.files.length} 个草稿文件，自动进入第 ${ctx.attemptNumber + 1} 轮返工修复。`,
    );
    return ctx;
  }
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

function scanCandidate(ctx, coding) {
  const lastSelf = coding.selfChecks?.at(-1);
  ctx.lastSelf = lastSelf ?? null;
  const audit = runStaticAudit(coding.files, { stackProfile: ctx.stackProfile });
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
  return audit;
}

function finalizeCodingSuccess(ctx, coding, audit) {
  const lastSelf = ctx.lastSelf;
  if (ctx.attemptNumber > 1 && ctx.bugTracker.length > 0) {
    ctx.bugTracker = markBugTrackerResolvedForRework(ctx.bugTracker, ctx.attemptNumber);
  }
  ctx.tracer.finishNode('coding', {
    status: 'passed',
    proof: { candidateCommit: coding.candidateCommit, sourceHash: coding.sourceHash, files: coding.files.length,
      checked: audit.passed },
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
  if (ctx.taskPlan?.executionMode === 'single_dev') return null;
  const canUseLayers = (!ctx.codingDraft || ctx.codingDraft.taskId) && ctx.template === 'standard'
    && attemptNumber === 1
    && !ctx.trimmedIteration
    && ctx.planSchedule?.layers?.some(layer => layer.taskIds?.length);
  return canUseLayers ? { layers: ctx.planSchedule.layers } : null;
}

function recordCodingOutcome(ctx, coding, attemptNumber) {
  if (coding.browserMemory) ctx.browserMemory = coding.browserMemory;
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
  if (coding.parallelSummary) ctx.parallelIntegration = coding.parallelSummary;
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

function replayNames(current, feedback) {
  const review = current ?? feedback?.previousReview ?? feedback ?? {};
  const failures = review.httpFailures ?? review.http ?? [];
  return [...new Set([...failures.map(item => item?.name).filter(Boolean), ...(review.disputedHttp ?? [])])];
}

function developmentOptions(ctx) {
  return { adaptive: ctx.strategy?.intake === 'source', browserMemory: ctx.browserMemory };
}

function checkStagePlan(ctx, attemptNumber) {
  if (ctx.codingDraft || (!ctx.stageState && attemptNumber !== 1))
    throw new Error('阶段检查点缺失或与整包返工草稿不一致，请从已确认的阶段计划恢复。');
  if (!ctx.taskPlan?.stages?.length || ctx.taskPlan.source !== 'supervised-stages') throw new Error('缺少已核准的阶段任务图。');
}

function needsDeliveryDocsInBrowser(testPlan) {
  const rows = testPlan?.testMatrix ?? [];
  return rows.some(r => /readDelivery|交付文档|文档追溯|delivery\s+doc/iu.test(`${r?.dimension || ''} ${r?.scenario || ''} ${r?.expectedResult || ''}`));
}

function buildPreAuthorBrowser(ctx) {
  if (!ctx.runBrowser || ctx.stagePolicy?.failFast) return null;
  const scope = verificationScope(ctx);
  if (needsDeliveryDocsInBrowser(scope.testPlan)) return null;
  const probeLlm = ctx.guardedLlm('verification', undefined, { nodeId: 'e2e_test' });
  if (!probeLlm?.nativeAgent) return null;
  return async (base, signal) => {
    const validatedFiles = validateWebDeliverySources(base.files);
    const llm = ctx.guardedLlm('verification', undefined, { nodeId: 'e2e_test', files: validatedFiles, commit: base.commit });
    const batch = planScriptBatches({ spec: ctx.specResult.spec, testPlan: scope.testPlan, nativeAgent: true }).find(b => b.kind === 'browser');
    if (!batch) return null;
    ctx.tracer.log('coding', 'info', 'final_stage_e2e_overlap', '最终阶段 HTTP 验收与 Playwright 浏览器脚本预生成并行启动。');
    const authored = await authorBrowserTestsDirect({
      llm: { nativeAgent: true, verificationNative: true, chat: opts => llm.chat(opts) },
      requirements: ctx.effectiveRequirements,
      spec: ctx.specResult.spec,
      requirementsBaseline: requirementsContext(ctx.meetingResult),
      testPlan: scope.testPlan,
      candidateFiles: validatedFiles,
      chat: opts => llm.chat({ ...opts, signal, role: 'verification', verificationNodeId: 'e2e_test' }),
      batch,
      executable: ctx.executable,
      startRuntime: ctx.startRuntime ?? startWebRuntime,
      launchBrowser: ctx.launchBrowser ?? launchEdgeBrowser,
      tracer: ctx.tracer,
      signal,
      attempt: ctx.attemptNumber,
    });
    if (!authored?.code) return null;
    ctx.preAuthoredBrowser = {
      sourceHash: base.digest,
      candidateCommit: base.commit,
      browserTestCode: authored.code,
      browserHash: createHash('sha256').update(authored.code).digest('hex'),
      browserTitles: authored.titles,
      applicationFailures: authored.applicationFailures ?? [],
      repairNotes: authored.repairNotes ?? [],
      pending: authored.pending ?? [],
      unresolvedCases: authored.unresolvedCases ?? [],
      browserDraft: authored.browserDraft ?? null,
    };
    return ctx.preAuthoredBrowser;
  };
}

function stageOptions(ctx, attemptNumber) {
  if (!ctx.stagePolicy) return null;
  if (ctx.stageState?.status === 'completed' && (attemptNumber !== 1 || ctx.codingDraft)) return null;
  checkStagePlan(ctx, attemptNumber);
  const controls = ctx.stageControl;
  const preAuthorBrowser = buildPreAuthorBrowser(ctx);
  return {
    policy: ctx.stagePolicy, resume: ctx.stageState ?? null, seed: controls?.seed,
    listen: controls?.listen, commands: controls?.commands, resumeAuthorized: controls?.resumeAuthorized,
    verifier: base => ctx.guardedLlm('verification', undefined, { nodeId: 'api_test', files: base.files, commit: base.commit }),
    reviewer: base => ctx.guardedLlm('review', undefined, { nodeId: 'review', files: base.files, commit: base.commit }),
    ...(preAuthorBrowser ? { preAuthorBrowser } : {}),
    supervisor: () => ctx.guardedLlm('engineering', undefined, { nodeId: 'planning' }),
    onDecision: decision => {
      if (!decision) return;
      ctx.decisions = [...(ctx.decisions ?? []), decision];
    },
    async save(state, view, event) {
      ctx.stageState = state;
      await emitStageSnapshot(ctx, 'coding');
      if (controls?.publish) await controls.publish(view, event, state.controls);
      else ctx.onProgress({ phase: 'stage_coordination', coordination: view, message: event.text });
      if (['defect', 'recall', 'stage_passed', 'stage_diff_reviewed', 'reverified', 'paused', 'stop', 'supervisor_reassign', 'supervisor_split', 'supervisor_checkin', 'correction_exhausted'].includes(event.type))
        ctx.tracer.log('coding', ['defect', 'stop', 'correction_exhausted'].includes(event.type) ? 'warn' : 'info', 'stage_' + event.type, event.text);
      if (state.status === 'completed') ctx.tracer.registerArtifact({
        nodeId: 'coding', stageId: 'implementation', name: 'milestones.json', title: '阶段版本与独立复验记录',
        kind: 'json', content: JSON.stringify({ ...view, events: state.events }, null, 2),
      });
    },
  };
}

function requirementsWithSelfImprovingMemory(ctx) {
  if (!ctx.memoryStore) return ctx.effectiveRequirements;
  try {
    const { block, entries } = buildSelfImprovingPromptFeedback({
      memoryStore: ctx.memoryStore,
      projectId: ctx.projectId,
      role: 'coding',
      stackId: ctx.appProfile?.stackId ?? null,
    });
    if (!block) return ctx.effectiveRequirements;
    ctx.tracer.log('coding', 'info', 'memory_feedback_injected', `已自动注入 ${entries.length} 条历史复盘与平台防踩坑约束。`);
    return `${ctx.effectiveRequirements}\n\n${block}`;
  } catch {
    return ctx.effectiveRequirements;
  }
}

function resolveReworkHttpContext(ctx) {
  const previousHttpTestCode = ctx.previousScripts?.httpTestCode ?? ctx.codingDraft?.scripts?.httpTestCode ?? null;
  const feedback = ctx.codingDraft?.feedback;
  const failedHttpNames = replayNames(ctx.reworkFeedback, feedback);
  return { previousHttpTestCode, failedHttpNames };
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
    const { previousHttpTestCode, failedHttpNames } = resolveReworkHttpContext(ctx);
    const coding = await runAgenticCoder({
      stageOptions: stageOptions(ctx, attemptNumber),
      llm: ctx.guardedLlm('coding'),
      integrationLlm: ctx.guardedLlm('coding', 'integration'),
      rescueLlm: ctx.guardedLlm('coding', 'rescue'),
      stackProfile: ctx.stackProfile ?? null,
      requireUnitTests: true,
      ...developmentOptions(ctx),
      requirements: requirementsWithSelfImprovingMemory(ctx),
      retryNote: ctx.nodeNotes?.coding,
      spec: ctx.specResult.spec,
      requirementCoverage: ctx.requirementCoverage ?? null,
      requirementsBaseline: requirementsContext(ctx.meetingResult),
      taskPlan: ctx.taskPlan,
      ...verificationScope(ctx),
      verifyBeforeCommit: true,
      layeredPlan,
      maxParallelDevs: ctx.maxParallelDevs,
      scopeProfile: ctx.taskPlan?.scopeProfile ?? null,
      increments: layeredPlan ? ctx.increments : null,
      onRejectedBatch: async catalog => {
        ctx.increments = catalog;
        await emitStageSnapshot(ctx, 'coding');
      },
      draft: ctx.codingDraft,
      onIncrement: async catalog => {
        ctx.codingDraft = null;
        ctx.increments = catalog;
        await emitStageSnapshot(ctx, 'coding');
      },
      feedback: ctx.reworkFeedback,
      previousHttpTestCode,
      failedHttpNames,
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
      isPauseRequested: ctx.isPauseRequested,
      onProgress: detail => {
        if (detail?.phase === 'task_status' && detail.taskStatuses) {
          ctx.latestTaskStatuses = detail.taskStatuses;
        }
        ctx.onProgress({ phase: 'coding', attempt: attemptNumber, ...detail });
      },
    });
    ctx.lastCodingDurationMs = Date.now() - codingStartedAt;

    recordCodingOutcome(ctx, coding, attemptNumber);
    if (coding.status === 'paused') {
      return handleCodingPaused(ctx, coding, layeredPlan);
    }
    if (coding.status !== 'completed') {
      return handleCodingFailure(ctx, coding, layeredPlan);
    }
    ctx.codingDraft = null;
    ctx.increments = null;
    const audit = scanCandidate(ctx, coding);
    if (!audit.passed) {
      const blockers = staticBlockers(audit);
      const detail = blockers.map(f => f.ruleId + ' · ' + f.file + ' L' + f.line + ' · ' + f.message).join('\n');
      ctx.lastCoding = { ...coding, status: 'failed', staticBlockers: blockers, error: '静态检查未通过。' + detail };
      // All planned increments have already run. Repair the full draft and
      // rerun every gate before accepting this or any subsequent candidate.
      return handleCodingFailure(ctx, ctx.lastCoding, null);
    }
    finalizeCodingSuccess(ctx, coding, audit);
    return finishBoundary(ctx, 'coding', 'api_test');
  },
};
