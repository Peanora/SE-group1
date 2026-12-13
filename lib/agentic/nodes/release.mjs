import { hasVerifiedArchive, releaseBlocker } from '../delivery/release-policy.mjs';
import { summarizeReceipts } from '../llm.mjs';
import {
  buildIntegrationTestReport,
  buildPspPostmortemReport,
  buildRtmMatrix,
} from '../reports.mjs';
import {
  formatArchiveVerificationFailure,
  sealAgenticDeliveryArchive,
  verifyAgenticDeliveryArchive,
} from '../delivery/archive.mjs';
import { computeEstimateDeviation } from '../schedule.mjs';
import { appendNfrRowsToRtm } from '../design-review.mjs';
import {
  appendEstimateDeviationHistory,
  readEstimateDeviationHistory,
} from '../estimate-history.mjs';
import { collectDeliveryResult, pauseForHumanGate } from './context.mjs';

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
      coldStartCheck: ctx.coldStartCheck,
      signal: ctx.combinedSignal,
    });
  } catch (verifyErr) {
    return {
      status: 'checks_failed',
      error: verifyErr?.message || 'Clean-directory verification runtime error.',
      sourceUnchanged: true,
      terminationConfirmed: true,
    };
  }
}

function registerFinalReleaseReports(ctx, sealed, acceptance, releaseVerification, priorDeviationHistory) {
  ctx.integrationReport = buildIntegrationTestReport({
    spec: ctx.specResult.spec,
    attempts: ctx.attempts,
    testPlan: ctx.designReview?.testPlan ?? null,
    rtm: ctx.rtmReport,
    releaseVerification,
    apiLatencyStats: acceptance.execution?.http?.latencyStats ?? null,
  });
  const passed = ctx.integrationReport.overallPassed && hasVerifiedArchive(sealed, releaseVerification);
  const error = releaseVerification?.status === 'checks_failed'
    ? formatArchiveVerificationFailure(releaseVerification)
    : releaseBlocker(ctx.integrationReport);
  ctx.tracer.finishNode('release', {
    status: passed ? 'passed' : 'failed',
    summary: passed ? '四层验收与需求验证通过，可下载源码。SHA-256 ' + sealed.sha256.slice(0, 12) : error,
  });
  ctx.pspReport = buildPspPostmortemReport(buildPspReportParams(ctx, priorDeviationHistory));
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
  ctx.tracer.registerArtifact({
    nodeId: 'release',
    name: 'psp-postmortem.md',
    title: 'PSP 过程度量与 Postmortem 复盘',
    stageId: 'export',
    kind: 'markdown',
    content: ctx.pspReport.markdown,
  });
  return passed ? null : error;
}

async function sealDeliveryPackage(ctx, coding, acceptance) {
  const meeting = ctx.meetingResult || {};
  const designReview = ctx.designReview || {};
  const artifacts = ctx.tracer.listArtifacts();
  const sealed = await sealAgenticDeliveryArchive({
    projectId: ctx.projectId,
    runId: ctx.runId,
    requirements: ctx.effectiveRequirements,
    meetingMinutesMarkdown: meeting.minutesMarkdown ?? null,
    prdMarkdown: meeting.prdMarkdown ?? null,
    requirementsSpecJson: artifacts.find(file => file.name === 'srs.json')?.content,
    designBaseJson: artifacts.find(file => file.name === 'design-base.json')?.content,
    spec: ctx.specResult.spec,
    specMarkdown: ctx.specResult.specMarkdown,
    taskPlan: ctx.taskPlan,
    architectureMarkdown: ctx.architectureMarkdown,
    tasksMarkdown: ctx.tasksMarkdown,
    scheduleMarkdown: ctx.scheduleMarkdown,
    designReviewMarkdown: designReview.designReviewMarkdown ?? null,
    testPlanMarkdown: designReview.testPlanMarkdown ?? null,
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
      summary: '正在原子封存交付源码 ZIP，并在全新空目录解包执行冷启动（npm start）与独立双套件复验。',
      inputContext: {
        fromNode: 'review',
        candidateCommit: coding.candidateCommit,
        sourceHash: coding.sourceHash,
        reviewReport: `review-report-r${ctx.attemptNumber}.md`,
      },
    });
    if (ctx.needsHumanGate?.('release')) {
      ctx.terminalResult = pauseForHumanGate(ctx, 'release');
      return ctx;
    }
    ctx.onProgress({ phase: 'sealing', attempt: ctx.attemptNumber });
    const priorDeviationHistory = await readEstimateDeviationHistory(ctx.estimateHistoryDir);
    buildPreSealReports(ctx, coding, acceptance, priorDeviationHistory);

    const { sealed, deliveryMeta } = await sealDeliveryPackage(ctx, coding, acceptance);
    const releaseVerification = ctx.verifyArchive ? await runArchiveVerification(ctx, sealed) : null;
    const error = registerFinalReleaseReports(ctx, sealed, acceptance, releaseVerification, priorDeviationHistory);
    if (error) {
      ctx.terminalResult = collectDeliveryResult(ctx, {
        status: 'failed',
        phase: releaseVerification?.status === 'checks_failed' ? 'verifying_archive' : 'quality_gate',
        delivery: deliveryMeta,
        releaseVerification,
        zipBytes: sealed.zipBytes,
        error,
      });
      return ctx;
    }
    await appendEstimateDeviationHistory(ctx.estimateHistoryDir, {
      runId: ctx.runId,
      recordedAt: new Date().toISOString(),
      summary: ctx.estimateDeviation?.summary,
    });
    ctx.terminalResult = collectDeliveryResult(ctx, {
      status: 'completed',
      phase: 'completed',
      delivery: deliveryMeta,
      releaseVerification,
      zipBytes: sealed.zipBytes,
      error: null,
    });
    return ctx;
  },
};
