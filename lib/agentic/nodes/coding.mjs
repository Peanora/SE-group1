import { buildHandoffContract } from '../context.mjs';
import { runAgenticCoder } from '../coder.mjs';
import { markBugTrackerResolvedForRework } from '../acceptance.mjs';
import { renderStaticAuditMarkdown, runStaticAudit } from '../static-audit.mjs';
import { collectDeliveryResult } from './context.mjs';

function buildCodingTestSuiteTrace(coding, lastSelf, attemptNumber) {
  if (!lastSelf) return null;
  const hasUnitTests = coding.files.some(f => /^tests\/.+\.test\.mjs$/u.test(f.path));
  const rawLog = [
    `Syntax checked: ${lastSelf.syntax?.checked ?? 0} files`,
    `Unit tests: ${lastSelf.tests?.passed ?? 0} passed / ${lastSelf.tests?.failed ?? 0} failed`,
    `Runtime smoke HTTP: ${lastSelf.smoke?.status ?? '—'}`,
    lastSelf.tests?.stderr || '',
  ].join('\n').trim();
  return {
    kind: 'unit_self_check',
    scriptArtifact: hasUnitTests ? `unit-tests-r${attemptNumber}.test.mjs` : null,
    passed: lastSelf.tests?.passed ?? 0,
    failed: lastSelf.tests?.failed ?? 0,
    cases: [],
    failures: lastSelf.tests?.failures ?? [],
    rawLog,
  };
}

function handleCodingFailure(ctx, coding) {
  ctx.tracer.finishNode('coding', {
    status: 'failed',
    summary: `第 ${ctx.attemptNumber} 轮编码未通过自检：${coding.error || 'unknown error'}`,
  });
  ctx.attempts.push({
    attemptId: ctx.attemptId,
    status: 'coding_failed',
    turns: coding.turns,
    candidateCommit: null,
    sourceHash: null,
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

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const codingNode = {
  id: 'coding',

  shouldRun(ctx) {
    return !ctx.terminalResult;
  },

  async run(ctx) {
    const attemptNumber = ctx.attemptNumber;
    ctx.onProgress({ phase: 'coding', attempt: attemptNumber, maxAttempts: ctx.limits.maxCodeAttempts });
    ctx.tracer.startNode('coding', {
      attempt: attemptNumber,
      summary: attemptNumber === 1
        ? (ctx.trimmedIteration ? '基于上一版成品源码启动增量修改编码与单元自测。' : '启动受控工具循环编码 Agent 编写前后端源码与单元测试。')
        : `第 ${attemptNumber} 轮返工：结合审查阻塞缺陷与失败测试日志定向修复代码。`,
      inputContext: {
        fromNode: attemptNumber === 1 ? 'planning' : 'review',
        planRevision: ctx.taskPlan.planRevision,
        reworkFeedback: ctx.reworkFeedback || null,
        preloadedFiles: ctx.previousFiles.map(f => f.path),
      },
    });

    const layeredPlan = ctx.template === 'standard'
      && attemptNumber === 1
      && !ctx.trimmedIteration
      && ctx.planSchedule?.layers?.length >= 2
      ? { layers: ctx.planSchedule.layers }
      : null;

    const coding = await runAgenticCoder({
      llm: ctx.guardedLlm('coding'),
      requirements: ctx.effectiveRequirements,
      spec: ctx.specResult.spec,
      taskPlan: ctx.taskPlan,
      layeredPlan,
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

    ctx.lastCoding = coding;
    if (coding.taskStatuses) ctx.latestTaskStatuses = coding.taskStatuses;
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

    if (coding.status !== 'completed') {
      return handleCodingFailure(ctx, coding);
    }
    return finalizeCodingSuccess(ctx, coding);
  },
};
