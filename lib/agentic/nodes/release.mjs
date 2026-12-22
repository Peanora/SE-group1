import { hasVerifiedArchive, releaseBlocker } from '../delivery/release-policy.mjs';
import { distillAndRecordRunLessons } from '../memory/self-improving-loop.mjs';
import { verifyStageRelease } from '../delivery/stage-release.mjs';
import { currentTestPlan } from './verification-plan.mjs';
import { evaluateReleasePrerequisites } from '../workflow/node-registry.mjs';
import { NODE_EVIDENCE_VERSION } from '../workflow/node-evidence.mjs';
import { summarizeReceipts } from '../llm.mjs';
import {
  buildDeliverySummary,
  buildIntegrationTestReport,
  buildPspPostmortemReport,
  buildReleaseReceipt,
  buildRtmMatrix,
  projectConsolidatedAppendices,
} from '../reports.mjs';
import {
  formatMatrixItemBrief,
  isVersionMismatched,
  selectLatestCandidateAttempt,
} from '../reports/matrix-verification.mjs';
import { APPENDIX_CATALOG } from '../reports/summary-evidence.mjs';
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

function hasAcceptanceExecutionCases(acceptance) {
  const exec = acceptance?.execution;
  return Boolean(exec?.http?.cases?.length || exec?.browserSuite?.cases?.length || exec?.contractSuite?.cases?.length);
}

function resolveReleaseCandidateVersion(coding, acceptance) {
  const candidateCommit = nonEmptyString(coding?.candidateCommit) ?? nonEmptyString(acceptance?.candidateCommit);
  const sourceHash = nonEmptyString(coding?.sourceHash) ?? nonEmptyString(acceptance?.sourceHash);
  return { candidateCommit, sourceHash };
}

function resolveCandidateLatencyStats(acceptance, candidateVersion) {
  const stats = acceptance?.execution?.http?.latencyStats ?? null;
  if (!stats) return null;
  const mismatch = isVersionMismatched(acceptance, candidateVersion.candidateCommit, candidateVersion.sourceHash)
    || isVersionMismatched(acceptance?.execution?.http, candidateVersion.candidateCommit, candidateVersion.sourceHash);
  return mismatch ? null : stats;
}

function resolveRtmEvidenceOptions(ctx, coding, acceptance) {
  const attempts = Array.isArray(ctx.attempts) ? ctx.attempts : [];
  const { candidateCommit, sourceHash } = resolveReleaseCandidateVersion(coding, acceptance);
  if (!candidateCommit && !sourceHash) {
    return { attempts, candidateCommit: null, sourceHash: null, matched: attempts.length > 0 };
  }
  const matchedAttempt = selectLatestCandidateAttempt(attempts, { candidateCommit, sourceHash });
  if (matchedAttempt) {
    return { attempts, candidateCommit, sourceHash, matched: true };
  }
  if (!hasAcceptanceExecutionCases(acceptance) && attempts.length > 0) {
    return { attempts, candidateCommit: null, sourceHash: null, matched: false };
  }
  return { attempts, candidateCommit, sourceHash, matched: false };
}

function buildPreSealRtm(ctx, tasks, coding, acceptance) {
  const prd = ctx.meetingResult?.prd ?? null;
  const testPlan = currentTestPlan(ctx);
  const evidence = resolveRtmEvidenceOptions(ctx, coding, acceptance);
  const review = evidence.matched && !isVersionMismatched(acceptance, evidence.candidateCommit, evidence.sourceHash)
    ? acceptance.review
    : null;
  const base = buildRtmMatrix({
    prd, meetingMode: ctx.meetingResult?.mode,
    spec: ctx.specResult.spec,
    tasks,
    candidateFiles: coding.files,
    stackProfile: ctx.stackProfile,
    taskStatuses: coding.taskStatuses,
    testPlan,
    attempts: evidence.attempts,
    candidateCommit: evidence.candidateCommit,
    sourceHash: evidence.sourceHash,
    review,
    decisions: ctx.decisions ?? [],
  });
  return appendNfrRowsToRtm(base, {
    browserTestCode: acceptance.scripts?.browserTestCode,
    spec: ctx.specResult.spec,
    prd,
    testPlan,
    attempts: evidence.attempts,
    candidateCommit: evidence.candidateCommit,
    sourceHash: evidence.sourceHash,
  });
}

function collectAppendixInputs(ctx, acceptance) {
  return {
    spec: ctx.specResult.spec,
    prdMarkdown: ctx.meetingResult?.prdMarkdown ?? '',
    specMarkdown: ctx.specResult.specMarkdown ?? '',
    architectureMarkdown: ctx.architectureMarkdown ?? '',
    tasksMarkdown: ctx.tasksMarkdown ?? '',
    designReviewMarkdown: ctx.designReview?.designReviewMarkdown ?? '',
    riskRegisterMarkdown: ctx.designReview?.riskRegisterMarkdown ?? '',
    rtmMarkdown: ctx.rtmReport.markdown,
    integrationMarkdown: ctx.integrationReport.markdown,
    reviewMarkdown: acceptance.reportMarkdown ?? '',
    pspMarkdown: ctx.pspReport.markdown,
    contextTelemetry: ctx.contextTelemetry?.snapshot() ?? null,
  };
}

function buildReleaseSummaryBase(ctx) {
  return {
    executionMode: 'greenfield',
    spec: ctx.specResult.spec,
    requirementCoverage: ctx.requirementCoverage ?? null,
    rtm: ctx.rtmReport,
    integrationReport: ctx.integrationReport,
    nodeTraces: ctx.tracer.snapshot(),
    attempts: ctx.attempts,
    designReview: ctx.designReview ?? null,
    usage: summarizeReceipts(ctx.allReceipts),
    durationMs: ctx.priorDurationMs + (Date.now() - ctx.startedAt),
    contextTelemetry: ctx.contextTelemetry?.snapshot() ?? null,
  };
}

function buildPreSealReports(ctx, coding, acceptance, priorDeviationHistory) {
  const tasks = ctx.taskPlan?.tasks ?? [];
  const candidateVersion = resolveReleaseCandidateVersion(coding, acceptance);
  ctx.estimateDeviation = computeEstimateDeviation({
    tasks,
    actuals: ctx.taskActuals ?? {},
    history: priorDeviationHistory,
  });
  ctx.rtmReport = buildPreSealRtm(ctx, tasks, coding, acceptance);
  ctx.integrationReport = buildIntegrationTestReport({
    spec: ctx.specResult.spec,
    appProfile: ctx.appProfile ?? null,
    attempts: ctx.attempts,
    testPlan: currentTestPlan(ctx),
    rtm: ctx.rtmReport,
    candidateCommit: candidateVersion.candidateCommit,
    sourceHash: candidateVersion.sourceHash,
    releaseVerification: null,
    apiLatencyStats: resolveCandidateLatencyStats(acceptance, candidateVersion),
  });
  ctx.pspReport = buildPspPostmortemReport(buildPspReportParams(ctx, priorDeviationHistory));
  ctx.preSealAppendices = projectConsolidatedAppendices(collectAppendixInputs(ctx, acceptance));
  ctx.preSealSummary = buildDeliverySummary({
    preSeal: true,
    availableAppendices: APPENDIX_CATALOG.map(item => item.name),
    ...buildReleaseSummaryBase(ctx),
  });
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

function recordFinalReleaseReceipt(ctx, sealed, acceptance, releaseVerification, { passed, phase, error }) {
  ctx.releaseReceipt = buildReleaseReceipt({
    projectId: ctx.projectId,
    runId: ctx.runId,
    executionMode: 'greenfield',
    status: passed ? 'completed' : 'failed',
    phase,
    passed,
    candidateCommit: ctx.lastCoding?.candidateCommit ?? acceptance?.candidateCommit ?? null,
    sourceHash: ctx.lastCoding?.sourceHash ?? acceptance?.sourceHash ?? null,
    delivery: { sha256: sealed.sha256, bytes: sealed.bytes },
    releaseVerification,
    integrationReport: ctx.integrationReport,
    error: passed ? null : error,
    reverified: false,
  });
  ctx.tracer.registerArtifact({
    nodeId: 'release', name: 'RELEASE-RECEIPT.json', title: '交付封存与复验终态凭据',
    stageId: 'export', kind: 'json', tier: 'evidence', content: `${JSON.stringify(ctx.releaseReceipt, null, 2)}\n`,
  });
}

function registerConsolidatedPyramidArtifacts(ctx, sealed, acceptance, releaseVerification, passed, error) {
  const appendices = projectConsolidatedAppendices(collectAppendixInputs(ctx, acceptance));
  const phase = passed ? 'completed' : (releaseVerification?.status === 'checks_failed' ? 'verifying_archive' : 'quality_gate');
  ctx.tracer.registerArtifact({
    nodeId: 'release', name: 'appendix-requirements-design.md', title: '附录 A · 需求基线、架构与前置设计评审',
    stageId: 'export', kind: 'markdown', tier: 'appendix', content: appendices.requirementsDesign,
  });
  ctx.tracer.registerArtifact({
    nodeId: 'release', name: 'appendix-verification-rtm.md', title: '附录 B · 需求追踪矩阵与四层验收明细',
    stageId: 'export', kind: 'markdown', tier: 'appendix', content: appendices.verificationRtm,
  });
  ctx.tracer.registerArtifact({
    nodeId: 'release', name: 'appendix-review-metrics.md', title: '附录 C · 独立代码审查与 PSP 过程度量',
    stageId: 'export', kind: 'markdown', tier: 'appendix', content: appendices.reviewMetrics,
  });
  recordFinalReleaseReceipt(ctx, sealed, acceptance, releaseVerification, { passed, phase, error });
  ctx.deliverySummary = buildDeliverySummary({
    ...buildReleaseSummaryBase(ctx),
    status: passed ? 'completed' : 'failed',
    phase,
    error: passed ? null : error,
    releaseVerification,
    delivery: { sha256: sealed.sha256, bytes: sealed.bytes },
    artifacts: ctx.tracer.listArtifacts(),
  });
  ctx.tracer.registerArtifact({
    nodeId: 'release', name: 'DELIVERY-SUMMARY.md', title: '交付总览报告（1+3 主入口）',
    stageId: 'export', kind: 'markdown', tier: 'summary', content: ctx.deliverySummary.markdown,
  });
}

function formatReleaseQualityError(integrationReport, rtmReport) {
  const base = releaseBlocker(integrationReport);
  if (integrationReport?.versionAligned === false) {
    return `${base} 当前候选版本与验收轮次或需求追踪矩阵版本不一致。`;
  }
  const missing = integrationReport?.missingMatrixItems?.length
    ? integrationReport.missingMatrixItems
    : (rtmReport?.summary?.missingMatrixItems ?? []);
  if (!integrationReport?.exitCriteria?.p0_verified && missing.length > 0) {
    return `${base} 缺失必测矩阵项：${missing.map(formatMatrixItemBrief).join('、')}。`;
  }
  return base;
}

function checkReleaseEvidence(ctx) {
  const snapshot = {
    id: ctx.runId, nodeEvidenceVersion: NODE_EVIDENCE_VERSION, workflowGraph: ctx.workflowGraph, appProfile: ctx.appProfile,
    gateApprovals: ctx.gateApprovals,
    nodeTraces: ctx.tracer.snapshot(), artifacts: ctx.tracer.listArtifacts(), automaticDelivery: { attempts: ctx.attempts },
  };
  return evaluateReleasePrerequisites(snapshot);
}

function recordSelfImprovingReleaseFeedback(ctx, passed, error) {
  if (!ctx.memoryStore) return;
  try {
    const feedback = distillAndRecordRunLessons({
      memoryStore: ctx.memoryStore,
      projectId: ctx.projectId,
      runId: ctx.runId,
      pspReport: ctx.pspReport,
      bugTracker: ctx.bugTracker,
      releasePassed: passed,
      failureReason: passed ? '' : error,
      stackId: ctx.appProfile?.stackId ?? null,
    });
    if (feedback.projectRecorded.length || feedback.platformRecorded.length) {
      ctx.tracer.log(
        'release',
        'info',
        'memory_feedback_recorded',
        `已自动沉淀复盘经验：本项目 ${feedback.projectRecorded.length} 条，平台共享 ${feedback.platformRecorded.length} 条（去重跳过 ${feedback.skippedDuplicates} 条），下轮编码将自动反哺注入。`,
      );
    }
  } catch {
    // Best-effort self-improving memory writeback; never block release completion.
  }
}

function registerFinalReleaseReports(ctx, coding, sealed, acceptance, releaseVerification, priorDeviationHistory) {
  const candidateVersion = resolveReleaseCandidateVersion(coding, acceptance);
  ctx.integrationReport = buildIntegrationTestReport({
    spec: ctx.specResult.spec,
    appProfile: ctx.appProfile ?? null,
    attempts: ctx.attempts,
    testPlan: currentTestPlan(ctx),
    rtm: ctx.rtmReport,
    candidateCommit: candidateVersion.candidateCommit,
    sourceHash: candidateVersion.sourceHash,
    releaseVerification,
    apiLatencyStats: resolveCandidateLatencyStats(acceptance, candidateVersion),
  });
  const evidence = checkReleaseEvidence(ctx);
  const passed = evidence.ok && ctx.integrationReport.overallPassed && hasVerifiedArchive(sealed, releaseVerification, ctx.appProfile ?? null);
  const qualityError = releaseVerification?.status === 'checks_failed'
    ? formatArchiveVerificationFailure(releaseVerification)
    : (!ctx.integrationReport.overallPassed ? formatReleaseQualityError(ctx.integrationReport, ctx.rtmReport) : '');
  const error = [qualityError, ...evidence.blockers].filter(Boolean).join(' ') || '交付包复验未通过。';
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
  ctx.tracer.finishNode('release', {
    status: passed ? 'passed' : 'failed',
    summary: passed ? '四层验收与需求验证通过，可下载源码。SHA-256 ' + sealed.sha256.slice(0, 12) : error,
    warnings: evidence.warnings,
    proof: { ...candidateVersion, archiveHash: sealed.sha256, checked: passed, attempt: ctx.attempts.at(-1) },
  });
  ctx.pspReport = buildPspPostmortemReport(buildPspReportParams(ctx, priorDeviationHistory));
  recordSelfImprovingReleaseFeedback(ctx, passed, error);
  ctx.tracer.registerArtifact({
    nodeId: 'release',
    name: 'psp-postmortem.md',
    title: 'PSP 过程度量与 Postmortem 复盘',
    stageId: 'export',
    kind: 'markdown',
    content: ctx.pspReport.markdown,
  });
  registerConsolidatedPyramidArtifacts(ctx, sealed, acceptance, releaseVerification, passed, error);
  return passed ? null : error;
}

function buildSealDocumentOptions(ctx, acceptance) {
  const meeting = ctx.meetingResult ?? {};
  const designReview = ctx.designReview ?? {};
  const preAppendices = ctx.preSealAppendices ?? {};
  const findContent = name => ctx.tracer.listArtifacts().find(file => file.name === name)?.content;
  const pick = (obj, key) => obj[key] ?? null;
  return {
    meetingMinutesMarkdown: pick(meeting, 'minutesMarkdown'),
    prdMarkdown: pick(meeting, 'prdMarkdown'),
    requirementsSpecJson: findContent('srs.json'),
    designBaseJson: findContent('design-base.json'),
    specMarkdown: ctx.specResult.specMarkdown,
    architectureMarkdown: ctx.architectureMarkdown,
    tasksMarkdown: ctx.tasksMarkdown,
    scheduleMarkdown: ctx.scheduleMarkdown,
    designReviewMarkdown: pick(designReview, 'designReviewMarkdown'),
    testPlanMarkdown: pick(designReview, 'testPlanMarkdown') ?? ctx.specResult?.testPlanMarkdown,
    riskRegisterMarkdown: pick(designReview, 'riskRegisterMarkdown'),
    reviewReportMarkdown: pick(acceptance, 'reportMarkdown'),
    deliverySummaryMarkdown: ctx.preSealSummary ? ctx.preSealSummary.markdown : null,
    appendixRequirementsDesignMarkdown: pick(preAppendices, 'requirementsDesign'),
    appendixVerificationRtmMarkdown: pick(preAppendices, 'verificationRtm'),
    appendixReviewMetricsMarkdown: pick(preAppendices, 'reviewMetrics'),
    rtmMarkdown: ctx.rtmReport.markdown,
    integrationTestReportMarkdown: ctx.integrationReport.markdown,
    pspPostmortemMarkdown: ctx.pspReport.markdown,
  };
}

async function sealDeliveryPackage(ctx, coding, acceptance) {
  const sealed = await sealAgenticDeliveryArchive({
    projectId: ctx.projectId,
    runId: ctx.runId,
    appProfile: ctx.appProfile ?? null,
    requirements: ctx.effectiveRequirements,
    spec: ctx.specResult.spec,
    taskPlan: ctx.taskPlan,
    files: coding.files,
    candidateCommit: coding.candidateCommit,
    acceptance,
    ...buildSealDocumentOptions(ctx, acceptance),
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
    await verifyStageRelease(ctx, coding);
    const priorDeviationHistory = await readEstimateDeviationHistory(ctx.estimateHistoryDir);
    buildPreSealReports(ctx, coding, acceptance, priorDeviationHistory);

    const { sealed, deliveryMeta } = await sealDeliveryPackage(ctx, coding, acceptance);
    const releaseVerification = ctx.verifyArchive ? await runArchiveVerification(ctx, sealed) : null;
    const error = registerFinalReleaseReports(ctx, coding, sealed, acceptance, releaseVerification, priorDeviationHistory);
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
