import { summarizeReceipts } from '../llm.mjs';
import {
  buildIntegrationTestReport,
  buildPspPostmortemReport,
  buildRtmMatrix,
} from '../reports.mjs';
import {
  formatArchiveVerificationFailure,
  isArchiveVerificationPassed,
  sealAgenticDeliveryArchive,
  sealFinalDeliveryReports,
  verifyAgenticDeliveryArchive,
} from '../delivery/archive.mjs';
import { computeEstimateDeviation } from '../schedule.mjs';
import { appendNfrRowsToRtm } from '../design-review.mjs';
import {
  appendEstimateDeviationHistory,
  readEstimateDeviationHistory,
} from '../estimate-history.mjs';
import { collectDeliveryResult, registerExecutiveSummary } from './context.mjs';

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function buildPspReportParams(ctx, priorDeviationHistory) {
  const parentRunId = nonEmptyString(ctx.parentRunId);
  const previousDeliveryCommit = nonEmptyString(ctx.previousDeliveryCommit);
  return {
    spec: ctx.specResult.spec,
    tasks: ctx.taskPlan?.tasks ?? [],
    nodeTraces: ctx.tracer.snapshot(),
    schedule: ctx.planSchedule,
    staticAudit: ctx.lastStaticAudit,
    bugTracker: ctx.bugTracker,
    attempts: ctx.attempts,
    usage: summarizeReceipts(ctx.allReceipts),
    durationMs: ctx.priorDurationMs + (Date.now() - ctx.startedAt),
    actuals: ctx.taskActuals ?? {},
    deviationHistory: priorDeviationHistory,
    meetingResult: ctx.meetingResult ?? null,
    designReview: ctx.designReview ?? null,
    isIteration: Boolean(ctx.isIteration || parentRunId || previousDeliveryCommit),
    parentRunId,
    previousDeliveryCommit,
  };
}

function buildPreSealRtm(ctx, tasks, coding, acceptance) {
  const prd = ctx.meetingResult?.prd ?? null;
  const testPlan = ctx.designReview?.testPlan ?? null;
  const base = buildRtmMatrix({
    prd,
    spec: ctx.specResult.spec,
    tasks,
    candidateFiles: coding.files,
    testPlan,
    attempts: ctx.attempts,
    review: acceptance.review,
  });
  return appendNfrRowsToRtm(base, { spec: ctx.specResult.spec, prd, testPlan, attempts: ctx.attempts });
}

function buildPreSealReports(ctx, coding, acceptance, priorDeviationHistory) {
  const tasks = ctx.taskPlan?.tasks ?? [];
  ctx.estimateDeviation = computeEstimateDeviation({
    tasks,
    actuals: ctx.taskActuals ?? {},
    history: priorDeviationHistory,
  });
  ctx.rtmReport = buildPreSealRtm(ctx, tasks, coding, acceptance);
  ctx.integrationReport = buildIntegrationTestReport({
    spec: ctx.specResult.spec,
    attempts: ctx.attempts,
    testPlan: ctx.designReview?.testPlan ?? null,
    rtm: ctx.rtmReport,
    releaseVerification: null,
    apiLatencyStats: acceptance.execution?.http?.latencyStats ?? null,
  });
  ctx.pspReport = buildPspPostmortemReport(buildPspReportParams(ctx, priorDeviationHistory));
}

async function runArchiveVerification(ctx, sealed) {
  ctx.onProgress({ phase: 'verifying_archive', attempt: ctx.attemptNumber });
  try {
    return await verifyAgenticDeliveryArchive({
      zipBytes: sealed.zipBytes,
      expectedSha256: sealed.sha256,
      outputDir: ctx.rootDir,
      executable: ctx.executable,
      startRuntime: ctx.startRuntime,
      ...(ctx.launchBrowser ? { launchBrowser: ctx.launchBrowser } : {}),
      runBrowser: ctx.runBrowser,
      runApiTest: ctx.runApiTest,
      coldStartCheck: ctx.coldStartCheck,
      stopOnFirstFailure: ctx.stopOnFirstFailure,
      signal: ctx.combinedSignal,
    });
  } catch (verifyErr) {
    ctx.combinedSignal?.throwIfAborted();
    return {
      status: 'checks_failed',
      error: verifyErr?.message || 'Clean-directory verification runtime error.',
      ...(verifyErr?.result && { frozenChecks: verifyErr.result }),
      sourceUnchanged: verifyErr?.result?.sourceUnchanged ?? null,
      terminationConfirmed: verifyErr?.result?.terminationConfirmed ?? null,
    };
  }
}

function registerFinalReleaseReports(ctx, acceptance, releaseVerification) {
  ctx.integrationReport = buildIntegrationTestReport({
    spec: ctx.specResult.spec,
    attempts: ctx.attempts,
    testPlan: ctx.designReview?.testPlan ?? null,
    rtm: ctx.rtmReport,
    releaseVerification,
    apiLatencyStats: acceptance.execution?.http?.latencyStats ?? null,
  });
  ctx.tracer.registerArtifact({
    nodeId: 'release',
    name: 'rtm-matrix.md',
    title: '全链路需求追踪矩阵（RTM）',
    stageId: 'export',
    kind: 'markdown',
    content: ctx.rtmReport.markdown,
  });
  ctx.tracer.registerArtifact({
    nodeId: 'release',
    name: 'integration-test-report.md',
    title: '集成测试报告（4 层验收）',
    stageId: 'export',
    kind: 'markdown',
    content: ctx.integrationReport.markdown,
  });
}

function buildReleaseGate(ctx, releaseVerification) {
  const untestedReqIds = ctx.rtmReport?.untestedReqIds ?? [];
  const integrationStatus = ctx.integrationReport?.overallStatus ?? 'unknown';
  const coldStartSkipped = Boolean(releaseVerification?.coldStart?.skipped);
  const warnings = [];
  if (untestedReqIds.length) warnings.push(`RTM 未测试需求 ${untestedReqIds.join(', ')}`);
  if (integrationStatus !== 'passed') warnings.push(`集成测试报告状态为 ${integrationStatus}`);
  if (coldStartSkipped) warnings.push('冷启动 npm start 已跳过');
  if (ctx.runReview === false) warnings.push('独立代码审查已跳过（未验证）');
  if (ctx.runE2eTest === false) warnings.push('端到端浏览器测试已跳过（未验证）');
  if (ctx.runApiTest === false) warnings.push('自动化接口测试已跳过（未验证）');
  return {
    status: warnings.length === 0 ? 'passed' : 'conditional_passed',
    untestedReqIds,
    integrationStatus,
    coldStartSkipped,
    warnings,
  };
}

function finalizeReleaseTrace(ctx, priorDeviationHistory) {
  const { releaseGate } = ctx;
  const evidence = `RTM 验证覆盖率 ${ctx.rtmReport.summary.verificationPassPct}%`;
  const conditional = releaseGate.status === 'conditional_passed';
  const summary = conditional
    ? `有条件交付（${evidence}）：${releaseGate.warnings.join('；')}。已开放下载。`
    : `交付包复验通过并开放下载（${evidence}，支持一键在线预览与增量迭代）。`;
  if (conditional) ctx.tracer.log('release', 'warn', 'release_gate', summary);
  ctx.tracer.finishNode('release', { status: 'passed', summary });

  ctx.pspReport = buildPspPostmortemReport(buildPspReportParams(ctx, priorDeviationHistory));
  ctx.tracer.registerArtifact({
    nodeId: 'release',
    name: 'psp-postmortem.md',
    title: 'PSP 过程度量与 Postmortem 复盘',
    stageId: 'export',
    kind: 'markdown',
    content: ctx.pspReport.markdown,
  });
}

async function sealDeliveryPackage(ctx, coding, acceptance) {
  const meeting = ctx.meetingResult || {};
  const designReview = ctx.designReview || {};
  const { spec, specMarkdown } = ctx.assembledSpec ?? ctx.specResult;
  const sealed = await sealAgenticDeliveryArchive({
    projectProfile: ctx.projectProfile,
    projectId: ctx.projectId,
    runId: ctx.runId,
    requirements: ctx.effectiveRequirements,
    meetingMinutesMarkdown: meeting.minutesMarkdown ?? null,
    prdMarkdown: meeting.prdMarkdown ?? null,
    spec,
    specMarkdown,
    taskPlan: ctx.taskPlan,
    architectureMarkdown: ctx.architectureMarkdown,
    tasksMarkdown: ctx.tasksMarkdown,
    scheduleMarkdown: ctx.scheduleMarkdown,
    designReviewMarkdown: designReview.designReviewMarkdown ?? null,
    testPlanMarkdown: designReview.testPlanMarkdown ?? null,
    testCases: ctx.testCases?.length ? ctx.testCases : designReview.testPlan?.testCases,
    requireViewports: Boolean(ctx.sliceTests && ctx.runE2eTest),
    sliceTests: ctx.sliceTests,
    screenshotArtifacts: ctx.tracer.listArtifacts(),
    riskRegisterMarkdown: designReview.riskRegisterMarkdown ?? null,
    reviewReportMarkdown: acceptance.reportMarkdown ?? null,
    rtmMarkdown: ctx.rtmReport.markdown,
    integrationTestReportMarkdown: ctx.integrationReport.markdown,
    pspPostmortemMarkdown: ctx.pspReport.markdown,
    files: coding.files,
    candidateCommit: coding.candidateCommit,
    acceptance,
  });
  ctx.tracer.log('release', 'info', 'seal', `已原子封存交付包（${sealed.bytes} 字节，SHA-256 ${sealed.sha256.slice(0, 12)}）。`);
  const deliveryMeta = {
    format: sealed.manifest.format,
    filename: `${ctx.projectId}-${ctx.runId.slice(0, 8)}-delivery.zip`,
    sha256: sealed.sha256,
    bytes: sealed.bytes,
    candidateCommit: coding.candidateCommit,
    sourceHash: coding.sourceHash,
    httpTestHash: acceptance.scripts.httpHash,
    browserTestHash: acceptance.scripts.browserHash,
    manifest: sealed.manifest,
  };
  return { sealed, deliveryMeta };
}

function logArchiveVerification(ctx, releaseVerification) {
  const coldStart = releaseVerification.coldStart || {};
  const coldStartLabel = coldStart.skipped ? '跳过' : `HTTP ${coldStart.httpStatus} / STOP_CONFIRMED`;
  ctx.tracer.log(
    'release',
    'success',
    'cold_start',
    `干净目录复验通过：冷启动 ${coldStartLabel}，HTTP ${releaseVerification.http?.passed ?? 0} 通过，Edge ${releaseVerification.browserSuite?.passed ?? 0} 通过。`,
  );
}

function settleRelease(ctx, sealed, deliveryMeta, { releaseVerification, error }) {
  const extra = {
    status: error ? 'failed' : 'completed', phase: error ? 'verifying_archive' : 'completed',
    releaseVerification, releaseGate: ctx.releaseGate, error,
  };
  const summaryArtifact = registerExecutiveSummary(ctx, extra);
  const finalized = sealFinalDeliveryReports(sealed, {
    executiveSummaryMarkdown: summaryArtifact.content,
    pspPostmortemMarkdown: ctx.pspReport.markdown,
  });
  const { sha256, bytes, manifest, zipBytes } = finalized;
  ctx.tracer.log('release', 'info', 'seal_reports', `交付报告已写入 ZIP（SHA-256 ${sha256.slice(0, 12)}）。`);
  ctx.terminalResult = collectDeliveryResult(ctx, {
    ...extra, summaryArtifact, zipBytes, delivery: { ...deliveryMeta, sha256, bytes, manifest },
    releaseVerification: releaseVerification ? { ...releaseVerification, deliveryArchiveHash: sha256 } : null,
  });
  return ctx;
}

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const releaseNode = {
  id: 'release',

  shouldRun(ctx) {
    return !ctx.terminalResult
      && ctx.lastAcceptance?.status === 'passed'
      && ctx.lastAcceptance?.routing === 'accepted';
  },

  async run(ctx) {
    const coding = ctx.lastCoding;
    const acceptance = ctx.lastAcceptance;
    if (acceptance.evidenceIndex) {
      ctx.tracer.registerArtifact({
        nodeId: 'release',
        name: 'evidence-index.md',
        title: '独立验收与审查证据索引',
        stageId: 'export',
        kind: 'markdown',
        content: acceptance.evidenceIndex,
      });
    }
    ctx.tracer.startNode('release', {
      attempt: ctx.attemptNumber,
      summary: '正在原子封存交付源码 ZIP，并在全新空目录按配置进行冷启动（npm start）与独立测试复验。',
      inputContext: {
        fromNode: 'review',
        candidateCommit: coding.candidateCommit,
        sourceHash: coding.sourceHash,
        reviewReport: acceptance.review.skipped ? null : `review-report-r${ctx.attemptNumber}.md`,
      },
    });
    ctx.onProgress({ phase: 'sealing', attempt: ctx.attemptNumber });
    const priorDeviationHistory = await readEstimateDeviationHistory(ctx.estimateHistoryDir);
    buildPreSealReports(ctx, coding, acceptance, priorDeviationHistory);

    const { sealed, deliveryMeta } = await sealDeliveryPackage(ctx, coding, acceptance);
    const releaseVerification = ctx.verifyArchive ? await runArchiveVerification(ctx, sealed) : null;
    ctx.combinedSignal?.throwIfAborted();
    registerFinalReleaseReports(ctx, acceptance, releaseVerification);
    if (releaseVerification && !isArchiveVerificationPassed(releaseVerification)) {
      const error = formatArchiveVerificationFailure(releaseVerification);
      ctx.tracer.finishNode('release', { status: 'failed', summary: error });
      return settleRelease(ctx, sealed, deliveryMeta, { releaseVerification, error });
    }
    if (releaseVerification) logArchiveVerification(ctx, releaseVerification);
    ctx.releaseGate = buildReleaseGate(ctx, releaseVerification);
    finalizeReleaseTrace(ctx, priorDeviationHistory);
    await appendEstimateDeviationHistory(ctx.estimateHistoryDir, {
      runId: ctx.runId,
      recordedAt: new Date().toISOString(),
      summary: ctx.estimateDeviation?.summary,
    });
    return settleRelease(ctx, sealed, deliveryMeta, { releaseVerification, error: null });
  },
};
