import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { validateWebDeliverySources } from '../runtime/web-delivery.mjs';
import { defaultSandboxExecutable } from '../runtime/sandbox-platform.mjs';
import { startWebRuntime } from '../runtime/web-runtime.mjs';
import { extractJsonObject, summarizeReceipts } from './llm.mjs';
import { buildHandoffContract, createPipelineTracer, digestText } from './context.mjs';
import { runRequirementsMeeting } from './meeting.mjs';
import { runDesignReviewGate } from './design-review.mjs';
import { cleanupWorkspace, runAgenticCoder } from './coder.mjs';
import { markBugTrackerResolvedForRework, runAgenticAcceptance } from './acceptance.mjs';
import { renderStaticAuditMarkdown, runStaticAudit } from './static-audit.mjs';
import {
  buildIntegrationTestReport,
  buildPspPostmortemReport,
  buildRtmMatrix,
} from './reports.mjs';
import {
  AGENTIC_WORKFLOW_TEMPLATES,
  buildPlanReview,
  computeCpmSchedule,
  generatePmTaskPlan,
  normalizeSpec,
  normalizeWorkflowTemplate,
  renderArchitectureMarkdown,
  renderSchedulePlanMarkdown,
  renderSpecMarkdown,
  renderTasksMarkdown,
} from './planning.mjs';
import { buildSpecMessages } from './prompts/spec.mjs';
import { buildCoderUserPrompt } from './prompts/coder.mjs';
import { buildPmPlanMessages } from './prompts/planning.mjs';
import {
  formatArchiveVerificationFailure,
  sealAgenticDeliveryArchive,
  verifyAgenticDeliveryArchive,
} from './delivery/archive.mjs';
import { createAgenticDeliveryService as createBaseAgenticDeliveryService } from './delivery/service.mjs';

export {
  AGENTIC_WORKFLOW_TEMPLATES,
  sealAgenticDeliveryArchive,
  verifyAgenticDeliveryArchive,
};

const jsonPretty = value => `${JSON.stringify(value, null, 2)}\n`;

export const AGENTIC_BUDGET = Object.freeze({
  maxSpecCalls: 6,
  maxCodeAttempts: 3,
  maxCoderTurnsPerAttempt: 26,
  maxTestRoundsPerCandidate: 2,
  maxTotalCalls: 80,
  timeoutMs: 900_000,
});

async function generateDesignSpec({ llm, requirements, meeting = null, tracer = null, signal }) {
  const messages = buildSpecMessages({ requirements, meeting });
  const res = await llm.chat({
    signal,
    role: 'spec',
    purpose: 'design_spec',
    jsonMode: true,
    maxOutputTokens: 4096,
    messages,
  });
  tracer?.recordPrompt('spec', {
    role: 'spec',
    purpose: 'design_spec',
    model: res.receipt?.model,
    messages,
    responsePreview: res.content,
    durationMs: res.receipt?.durationMs,
    inputTokens: res.receipt?.inputTokens,
    outputTokens: res.receipt?.outputTokens,
  });
  const parsed = extractJsonObject(res.content);
  const { spec, specHash } = normalizeSpec(parsed, requirements);
  return { spec, specHash, specMarkdown: renderSpecMarkdown(spec, requirements), receipt: res.receipt };
}

function defectSignature(acceptance) {
  const keys = (acceptance?.review?.blockingCodeDefects ?? []).map(item => item.key).sort();
  if (keys.length) return `code:${keys.join('|')}`;
  const httpFails = (acceptance?.execution?.http?.failures ?? []).map(f => `${f.name}:${f.message.slice(0, 80)}`).sort();
  const browserFails = (acceptance?.execution?.browserSuite?.failures ?? []).map(f => `${f.name}:${f.message.slice(0, 80)}`).sort();
  return `fail:${[...httpFails, ...browserFails].join('|')}`;
}

/**
 * Full single-authorization end-to-end white-box SE delivery pipeline:
 * Intake -> Multi-Agent Requirements Meeting (PRD) -> Design Spec -> PM Architecture & Task DAG ->
 * Controlled Tool-Loop Coder & Unit Tests -> Automated API/SQLite Tests -> Edge E2E Integration ->
 * 3-Agent Parallel Review + Review Report -> Sealed ZIP & Clean-Directory Cold-Start Verification.
 */
export async function runAgenticDelivery({
  projectId = 'project',
  runId = randomUUID(),
  requirements,
  workflowTemplate = 'standard',
  workflowGraph = null,
  approvedGates = [],
  requirePrdApproval = false,
  resumeFrom = null,
  initialFiles = [],
  iterationFeedback = null,
  parentRunId = null,
  llmForRole,
  rootDir,
  executable = defaultSandboxExecutable(),
  useSandbox = Boolean(executable),
  startRuntime = startWebRuntime,
  launchBrowser,
  runTests = null,
  runBrowser = true,
  parallelReviewSeats = true,
  enableRequirementsMeeting = null,
  verifyArchive = true,
  coldStartCheck = Boolean(executable),
  budget = AGENTIC_BUDGET,
  signal,
  isPauseRequested = null,
  onStageSnapshot = null,
  onCheckpoint = null,
  onProgress = () => {},
} = {}) {
  const template = normalizeWorkflowTemplate(workflowTemplate);
  const graphNodeById = new Map((workflowGraph?.nodes || []).map(n => [n.id, n]));
  const nodeEnabled = (id, fallback) => (graphNodeById.has(id) ? graphNodeById.get(id).enabled !== false : fallback);
  const approvedGateSet = new Set(Array.isArray(approvedGates) ? approvedGates : []);
  const needsHumanGate = id => Boolean(graphNodeById.get(id)?.requireHumanApproval && !approvedGateSet.has(id));
  const prdGateEnabled = Boolean(requirePrdApproval || needsHumanGate('meeting'));
  const runMeeting = enableRequirementsMeeting ?? (nodeEnabled('meeting', template === 'standard') || prdGateEnabled);
  const runDesignReview = nodeEnabled('design_review', template === 'standard');
  const trimmedIteration = typeof iterationFeedback === 'string' && iterationFeedback.trim() ? iterationFeedback.trim() : null;
  const effectiveRequirements = trimmedIteration
    ? `${requirements.trim()}\n\n## 用户增量修改与优化要求（基于上一版交付继续迭代）\n${trimmedIteration}`
    : requirements;
  const effectiveMaxAttempts = Number.isInteger(workflowGraph?.maxReworkRounds)
    ? Math.max(1, Math.min(5, workflowGraph.maxReworkRounds))
    : undefined;
  const limits = { ...AGENTIC_BUDGET, ...budget, ...(effectiveMaxAttempts ? { maxCodeAttempts: effectiveMaxAttempts } : {}) };
  const startedAt = Date.now();
  const priorDurationMs = Number.isFinite(resumeFrom?.priorDurationMs) ? Math.max(0, resumeFrom.priorDurationMs) : 0;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('delivery_timeout')), limits.timeoutMs);
  const onAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const combinedSignal = controller.signal;

  const allReceipts = Array.isArray(resumeFrom?.priorReceipts) ? [...resumeFrom.priorReceipts] : [];
  let totalCalls = allReceipts.length;

  const guardedLlm = role => {
    const base = llmForRole(role);
    return {
      async chat(opts) {
        if (totalCalls >= limits.maxTotalCalls) {
          throw Object.assign(new Error(`Exceeded delivery call budget (${limits.maxTotalCalls}).`), { code: 'budget_exceeded' });
        }
        totalCalls += 1;
        const res = await base.chat({ ...opts, signal: combinedSignal });
        if (res.receipt) allReceipts.push(res.receipt);
        return res;
      },
    };
  };

  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  const workspacesToClean = [];
  const attempts = [];
  let meetingResult = null;
  let specResult = null;
  let taskPlan = null;
  let planSchedule = null;
  let scheduleMarkdown = null;
  let designReview = null;
  let lastStaticAudit = null;
  let bugTracker = [];
  let rtmReport = null;
  let integrationReport = null;
  let pspReport = null;
  let latestTaskStatuses = {};
  let allLayerCommits = [];
  let planReview = null;
  let architectureMarkdown = null;
  let tasksMarkdown = null;
  let lastDefectSig = null;

  const tracer = createPipelineTracer({
    initialNodeTraces: resumeFrom?.priorNodeTraces ?? null,
    initialArtifacts: resumeFrom?.priorArtifacts ?? null,
    onUpdate: ({ nodeTraces, artifacts }) => {
      onProgress({
        phase: 'trace_update',
        workflowTemplate: template,
        nodeTraces,
        artifacts,
      });
    },
  });

  // Node 0: Intake baseline (initialize only on fresh start)
  const reqHash = digestText(effectiveRequirements);
  if (!resumeFrom) {
    tracer.registerArtifact({
      nodeId: 'intake',
      name: 'requirements.md',
      title: '原始需求基线快照',
      stageId: 'intake',
      kind: 'markdown',
      content: effectiveRequirements,
    });
    tracer.finishNode('intake', {
      status: 'passed',
      summary: `已锁定需求基线（${effectiveRequirements.length} 字符，SHA-256 ${reqHash.slice(0, 12)}）。`,
      handoffToNext: buildHandoffContract({
        fromNode: 'intake',
        toNode: runMeeting ? 'meeting' : 'spec',
        summary: runMeeting
          ? '将原始需求快照交接至多角色需求讨论会议（产品/架构/测试三席并发提案）。'
          : '轻量快速模板：将原始需求直接交接至需求规格 Agent。',
        artifactHashes: { 'requirements.md': reqHash },
        nextPromptPreview: effectiveRequirements.slice(0, 1500),
      }),
    });
  }

  const collectResult = extra => ({
    workflowTemplate: template,
    requirePrdApproval: prdGateEnabled,
    projectId,
    runId,
    meeting: meetingResult
      ? {
        round: meetingResult.round ?? 1,
        prd: meetingResult.prd,
        prdHash: meetingResult.prdHash,
        seats: meetingResult.seatOutputs,
        minutesMarkdown: meetingResult.minutesMarkdown,
        prdMarkdown: meetingResult.prdMarkdown,
      }
      : null,
    spec: specResult?.spec ?? null,
    specHash: specResult?.specHash ?? null,
    taskPlan,
    schedule: planSchedule,
    designReview: designReview
      ? {
        verdict: designReview.verdict,
        summary: designReview.summary,
        checklist: designReview.checklist,
        blockingFindings: designReview.blockingFindings,
        testPlan: designReview.testPlan,
        risks: designReview.risks,
        designReviewHash: designReview.designReviewHash,
        revisedBeforeCoding: Boolean(designReview.revisedBeforeCoding),
      }
      : null,
    planReview,
    staticAudit: lastStaticAudit,
    bugTracker,
    taskStatuses: latestTaskStatuses,
    layerCommits: allLayerCommits,
    rtm: rtmReport ? { rows: rtmReport.rows, summary: rtmReport.summary } : null,
    integrationReport: integrationReport
      ? {
        layers: integrationReport.layers,
        latencyStats: integrationReport.latencyStats,
        exitEvaluations: integrationReport.exitEvaluations,
        overallPassed: integrationReport.overallPassed,
      }
      : null,
    psp: pspReport
      ? {
        size: pspReport.size,
        effort: pspReport.effort,
        quality: pspReport.quality,
        scheduleCost: pspReport.scheduleCost,
        pipRecommendations: pspReport.pipRecommendations,
      }
      : null,
    artifacts: tracer.listArtifacts(),
    nodeTraces: tracer.snapshot(),
    attempts,
    usage: summarizeReceipts(allReceipts),
    receipts: allReceipts,
    durationMs: priorDurationMs + (Date.now() - startedAt),
    ...extra,
  });

  try {
    const gfResume = resumeFrom?.mode === 'resume_greenfield_gate' ? (resumeFrom.greenfieldSnapshot || {}) : null;
    const captureStageSnapshot = () => ({
      meetingResult,
      specResult,
      taskPlan,
      planSchedule,
      scheduleMarkdown,
      architectureMarkdown,
      tasksMarkdown,
      planReview,
      designReview,
    });
    const emitStageSnapshot = async stageId => {
      if (typeof onStageSnapshot === 'function') {
        await Promise.resolve(onStageSnapshot(stageId, {
          greenfieldSnapshot: captureStageSnapshot(),
          priorReceipts: allReceipts,
          priorDurationMs: priorDurationMs + (Date.now() - startedAt),
          priorNodeTraces: tracer.snapshot(),
          priorArtifacts: tracer.listArtifacts(),
        })).catch(() => {});
      }
    };
    const pauseAtSafeBoundary = nextNodeId => {
      onProgress({
        phase: 'paused',
        workflowTemplate: template,
        nodeTraces: tracer.snapshot(),
        artifacts: tracer.listArtifacts(),
        usage: summarizeReceipts(allReceipts),
        message: `已在节点 ${nextNodeId} 前安全暂停并保存检查点，可随时恢复执行。`,
      });
      return collectResult({
        status: 'paused',
        phase: nextNodeId,
        currentNodeId: nextNodeId,
        greenfieldSnapshot: captureStageSnapshot(),
        delivery: null,
        releaseVerification: null,
        zipBytes: null,
        error: null,
      });
    };
    const pauseForHumanGate = nodeId => {
      tracer.finishNode(nodeId, {
        status: 'awaiting_approval',
        summary: `节点「${nodeId}」已完成，按自定义工作流人工门禁配置暂停等待人工确认。`,
      });
      onProgress({
        phase: 'awaiting_human',
        workflowTemplate: template,
        pendingHumanNodeId: nodeId,
        nodeTraces: tracer.snapshot(),
        artifacts: tracer.listArtifacts(),
        usage: summarizeReceipts(allReceipts),
        message: `节点 ${nodeId} 已完成，暂停等待人工确认或提出修订意见。`,
      });
      return collectResult({
        status: 'awaiting_human',
        phase: 'awaiting_human',
        pendingHumanNodeId: nodeId,
        greenfieldSnapshot: captureStageSnapshot(),
        delivery: null,
        releaseVerification: null,
        zipBytes: null,
        error: null,
      });
    };

    // Node 1: Multi-Agent Requirements Meeting (or resume after human PRD / gate approval)
    if (gfResume?.meetingResult) {
      meetingResult = gfResume.meetingResult;
    } else if (resumeFrom?.mode === 'approve_prd' && resumeFrom.meetingResult?.prd) {
      meetingResult = resumeFrom.meetingResult;
      if (meetingResult.minutesMarkdown) {
        tracer.registerArtifact({
          nodeId: 'meeting',
          name: 'meeting-minutes.md',
          title: '多角色需求讨论纪要',
          stageId: 'meeting',
          kind: 'markdown',
          content: meetingResult.minutesMarkdown,
        });
      }
      if (meetingResult.prdMarkdown) {
        tracer.registerArtifact({
          nodeId: 'meeting',
          name: 'prd.md',
          title: '收敛产品需求基线（PRD）',
          stageId: 'meeting',
          kind: 'markdown',
          content: meetingResult.prdMarkdown,
        });
      }
      const approval = resumeFrom.approval ?? {};
      const approver = approval.approvedBy || 'Product Owner';
      const noteSuffix = approval.note ? `（备注：${approval.note}）` : '';
      const specMessagesPreview = buildSpecMessages({ requirements: effectiveRequirements, meeting: meetingResult })[1]?.content ?? '';
      tracer.finishNode('meeting', {
        status: 'passed',
        summary: `${approver} 已批准第 ${meetingResult.round ?? 1} 轮 PRD 基线（SHA-256 ${String(meetingResult.prdHash || '').slice(0, 12)}）${noteSuffix}，进入设计规格阶段。`,
        meetingAudit: {
          enableCrossCritique: workflowGraph?.enableCrossCritique !== false,
          critiques: meetingResult.critiques || [],
          evidenceAudit: meetingResult.evidenceAudit || null,
          baseline: meetingResult.baseline || null,
        },
        handoffToNext: buildHandoffContract({
          fromNode: 'meeting',
          toNode: 'spec',
          summary: `交接人工已确认的 PRD 基线（${meetingResult.prd.inScope.length} 条需求 + ${meetingResult.prd.personas?.length ?? 0} 类画像 + ${meetingResult.prd.nonFunctionalRequirements?.length ?? 0} 条 NFR）给设计规格 Agent。`,
          artifactHashes: {
            ...(meetingResult.minutesMarkdown ? { 'meeting-minutes.md': digestText(meetingResult.minutesMarkdown) } : {}),
            'prd.md': meetingResult.prdHash,
          },
          keyDecisions: meetingResult.prd.decisions.map(d => `${d.topic}: ${d.resolution}`),
          constraints: meetingResult.prd.outOfScope,
          nextPromptPreview: specMessagesPreview,
        }),
      });
    } else if (runMeeting) {
      const isRevise = resumeFrom?.mode === 'revise_meeting';
      const meetingRound = isRevise ? Math.max(2, Number(resumeFrom.round || 2)) : 1;
      const revisionFeedback = isRevise ? String(resumeFrom.revisionFeedback || '').trim() : null;
      const previousPrd = isRevise ? (resumeFrom.previousPrd ?? null) : null;

      onProgress({
        phase: 'meeting',
        workflowTemplate: template,
        meetingRound,
        message: isRevise
          ? `第 ${meetingRound} 轮多角色需求修订会议进行中（根据人工修订意见重新收敛 PRD）…`
          : '多角色需求评审会议进行中（产品 / 架构 / 测试三席并发讨论 + 主持人收敛 PRD）…',
      });
      tracer.startNode('meeting', {
        attempt: meetingRound,
        summary: isRevise
          ? `第 ${meetingRound} 轮修订：根据 Product Owner 意见重新召集三席提案并收敛 PRD 基线。`
          : '产品经理、系统架构师、测试负责人三席并发提案并由主持人收敛为标准 PRD 基线。',
        inputContext: {
          fromNode: isRevise ? 'prd_approval_gate' : 'intake',
          requirementHash: reqHash,
          requirementChars: effectiveRequirements.length,
          meetingRound,
          ...(revisionFeedback ? { revisionFeedback } : {}),
        },
      });
      meetingResult = await runRequirementsMeeting({
        llm: guardedLlm('spec'),
        requirements: effectiveRequirements,
        revisionFeedback,
        previousPrd,
        round: meetingRound,
        enableCritiqueRound: workflowGraph?.enableCrossCritique !== false,
        tracer,
        signal: combinedSignal,
      });
      tracer.registerArtifact({
        nodeId: 'meeting',
        name: 'meeting-minutes.md',
        title: '多角色需求讨论纪要',
        stageId: 'meeting',
        kind: 'markdown',
        content: meetingResult.minutesMarkdown,
      });
      tracer.registerArtifact({
        nodeId: 'meeting',
        name: 'prd.md',
        title: '收敛产品需求基线（PRD）',
        stageId: 'meeting',
        kind: 'markdown',
        content: meetingResult.prdMarkdown,
      });
      const specMessagesPreview = buildSpecMessages({ requirements: effectiveRequirements, meeting: meetingResult })[1]?.content ?? '';
      const handoff = buildHandoffContract({
        fromNode: 'meeting',
        toNode: 'spec',
        summary: `交接已收敛 PRD 基线（${meetingResult.prd.inScope.length} 条需求 + ${meetingResult.prd.personas?.length ?? 0} 类画像 + ${meetingResult.prd.nonFunctionalRequirements?.length ?? 0} 条 NFR + ${meetingResult.prd.outOfScope.length} 条防幻觉排除项）给设计规格 Agent。`,
        artifactHashes: {
          'meeting-minutes.md': digestText(meetingResult.minutesMarkdown),
          'prd.md': meetingResult.prdHash,
        },
        keyDecisions: meetingResult.prd.decisions.map(d => `${d.topic}: ${d.resolution}`),
        constraints: meetingResult.prd.outOfScope,
        nextPromptPreview: specMessagesPreview,
      });

      const meetingAudit = {
        enableCrossCritique: workflowGraph?.enableCrossCritique !== false,
        critiques: meetingResult.critiques || [],
        evidenceAudit: meetingResult.evidenceAudit || null,
        baseline: meetingResult.baseline || null,
      };
      if (prdGateEnabled) {
        tracer.finishNode('meeting', {
          status: 'awaiting_approval',
          summary: `第 ${meetingRound} 轮需求会议已收敛 PRD 基线（${meetingResult.prd.inScope.length} 条需求、${meetingResult.prd.personas?.length ?? 0} 类 Persona、${meetingResult.prd.scenarios?.length ?? 0} 个场景、${meetingResult.prd.nonFunctionalRequirements?.length ?? 0} 条 NFR），暂停等待人工确认。`,
          meetingAudit,
          handoffToNext: handoff,
        });
        onProgress({
          phase: 'awaiting_prd_approval',
          workflowTemplate: template,
          meeting: meetingResult.prd,
          prdHash: meetingResult.prdHash,
          meetingRound,
          nodeTraces: tracer.snapshot(),
          artifacts: tracer.listArtifacts(),
          usage: summarizeReceipts(allReceipts),
          message: `第 ${meetingRound} 轮需求讨论会已完成并生成 PRD（${meetingResult.prd.inScope.length} 条需求），等待人工确认后进入设计规格。`,
        });
        return collectResult({
          status: 'awaiting_prd_approval',
          phase: 'awaiting_prd_approval',
          delivery: null,
          releaseVerification: null,
          zipBytes: null,
          error: null,
        });
      }

      tracer.finishNode('meeting', {
        status: 'passed',
        summary: `三席并发讨论完成并收敛为标准 PRD 基线（${meetingResult.prd.inScope.length} 条需求、${meetingResult.prd.personas?.length ?? 0} 类 Persona、${meetingResult.prd.scenarios?.length ?? 0} 个场景、${meetingResult.prd.nonFunctionalRequirements?.length ?? 0} 条 NFR、${meetingResult.prd.acceptanceCriteria.length} 条 AC）。`,
        meetingAudit,
        handoffToNext: handoff,
      });
      await emitStageSnapshot('meeting');
      if (isPauseRequested?.()) return pauseAtSafeBoundary('spec');
      onProgress({
        phase: 'meeting_ready',
        workflowTemplate: template,
        meeting: meetingResult.prd,
        nodeTraces: tracer.snapshot(),
        artifacts: tracer.listArtifacts(),
        message: `需求讨论会议收敛完成：已生成会议纪要与标准 PRD 基线（${meetingResult.prd.inScope.length} 条范围条目）。`,
      });
    } else {
      tracer.finishNode('meeting', {
        status: 'skipped',
        summary: '当前为轻量快速工作流（fast），已按用户选择跳过多角色需求讨论会议。',
      });
    }

    // Node 2: Design Specification
    if (gfResume?.specResult) {
      specResult = gfResume.specResult;
    } else {
      onProgress({ phase: 'spec', workflowTemplate: template, message: trimmedIteration ? '正在结合用户修改意见更新设计规格…' : '正在基于需求基线生成结构化设计规格…' });
      tracer.startNode('spec', {
        attempt: 1,
        summary: meetingResult
          ? '读取多角色会议收敛 PRD 基线与原文快照，生成结构化设计规格（spec.md / spec.json）。'
          : '读取原始需求快照，生成结构化设计规格（spec.md / spec.json）。',
        inputContext: {
          fromNode: meetingResult ? 'meeting' : 'intake',
          requirementHash: reqHash,
          prdHash: meetingResult?.prdHash ?? null,
          prdItems: meetingResult?.prd?.inScope?.length ?? 0,
        },
      });
      specResult = await generateDesignSpec({
        llm: guardedLlm('spec'),
        requirements: effectiveRequirements,
        meeting: meetingResult,
        tracer,
        signal: combinedSignal,
      });
      tracer.registerArtifact({
        nodeId: 'spec',
        name: 'spec.md',
        title: '设计规格说明书',
        stageId: 'spec',
        kind: 'markdown',
        content: specResult.specMarkdown,
      });
      tracer.registerArtifact({
        nodeId: 'spec',
        name: 'spec.json',
        title: '结构化设计规格（JSON）',
        stageId: 'spec',
        kind: 'json',
        content: jsonPretty(specResult.spec),
      });
      const pmPromptPreview = buildPmPlanMessages({ requirements: effectiveRequirements, spec: specResult.spec })[1]?.content ?? '';
      tracer.finishNode('spec', {
        status: 'passed',
        summary: `设计规格已生成：${specResult.spec.requirements.length} 条需求条款、${specResult.spec.apiRoutes.length} 条接口契约、持久化=${specResult.spec.persistenceRequired ? 'SQLite' : '轻量'}。`,
        handoffToNext: buildHandoffContract({
          fromNode: 'spec',
          toNode: 'planning',
          summary: `交接结构化设计规格（${specResult.spec.requirements.length} 条 REQ）给 PM 架构与任务编排 Agent。`,
          artifactHashes: { 'spec.json': specResult.specHash },
          keyDecisions: specResult.spec.apiRoutes.slice(0, 12),
          nextPromptPreview: pmPromptPreview,
        }),
      });
      onProgress({
        phase: 'spec_ready',
        workflowTemplate: template,
        spec: specResult.spec,
        specHash: specResult.specHash,
        nodeTraces: tracer.snapshot(),
        artifacts: tracer.listArtifacts(),
        message: `设计规格已生成（${specResult.spec.requirements.length} 条需求条款）。`,
      });
      await emitStageSnapshot('spec');
      if (needsHumanGate('spec')) return pauseForHumanGate('spec');
      if (isPauseRequested?.()) return pauseAtSafeBoundary('planning');
    }

    // Node 3: PM Architecture & Task DAG Decomposition
    let previousFiles = Array.isArray(initialFiles) && initialFiles.length ? validateWebDeliverySources(initialFiles) : [];
    let previousCommit = null;
    let previousWorkspace = null;
    let previousScripts = null;
    let reworkFeedback = trimmedIteration
      ? {
        mode: 'user_iteration',
        parentRunId,
        instructions: trimmedIteration,
        guidance: 'The workspace is pre-populated with the previously accepted application source files. Preserve all working features unless modified by the user, apply targeted edit_file/write_file updates to fulfill every requested improvement, update tests/app.test.mjs, run run_self_check and probe_browser, then finish.',
      }
      : null;

    let coderUserPreview = '';
    if (gfResume?.taskPlan) {
      taskPlan = gfResume.taskPlan;
      planSchedule = gfResume.planSchedule ?? taskPlan.schedule ?? computeCpmSchedule(taskPlan.tasks);
      scheduleMarkdown = gfResume.scheduleMarkdown ?? renderSchedulePlanMarkdown(planSchedule, specResult.spec);
      architectureMarkdown = gfResume.architectureMarkdown ?? renderArchitectureMarkdown(taskPlan.architecture, specResult.spec);
      tasksMarkdown = gfResume.tasksMarkdown ?? renderTasksMarkdown(taskPlan.tasks, specResult.spec);
      planReview = gfResume.planReview ?? buildPlanReview(specResult.spec, taskPlan.tasks);
      coderUserPreview = buildCoderUserPrompt({
        requirements: effectiveRequirements,
        spec: specResult.spec,
        taskPlan,
        existingFiles: previousFiles,
        feedback: reworkFeedback,
      });
    } else {
      onProgress({
        phase: 'planning',
        workflowTemplate: template,
        message: template === 'standard'
          ? 'PM / 架构师 Agent 正在基于设计规格拆解无环任务 DAG…'
          : '轻量快速工作流：按设计规格生成基础任务编排视图…',
      });
      tracer.startNode('planning', {
        attempt: 1,
        summary: '基于设计规格生成分层系统架构与无环并行任务 DAG。',
        inputContext: {
          fromNode: 'spec',
          specHash: specResult.specHash,
          requirementIds: specResult.spec.requirements.map(r => r.id),
        },
      });
      taskPlan = await generatePmTaskPlan({
        llm: template === 'standard' ? guardedLlm('engineering') : null,
        requirements: effectiveRequirements,
        spec: specResult.spec,
        workflowTemplate: template,
        tracer,
        signal: combinedSignal,
      });
      architectureMarkdown = renderArchitectureMarkdown(taskPlan.architecture, specResult.spec);
      tasksMarkdown = renderTasksMarkdown(taskPlan.tasks, specResult.spec);
      planSchedule = taskPlan.schedule ?? computeCpmSchedule(taskPlan.tasks);
      scheduleMarkdown = renderSchedulePlanMarkdown(planSchedule, specResult.spec);
      planReview = buildPlanReview(specResult.spec, taskPlan.tasks);
      tracer.registerArtifact({
        nodeId: 'planning',
        name: 'architecture.md',
        title: '系统架构设计',
        stageId: 'architecture',
        kind: 'markdown',
        content: architectureMarkdown,
      });
      tracer.registerArtifact({
        nodeId: 'planning',
        name: 'task.md',
        title: 'PM 开发任务拆解与编排',
        stageId: 'tasks',
        kind: 'markdown',
        content: tasksMarkdown,
      });
      tracer.registerArtifact({
        nodeId: 'planning',
        name: 'schedule-plan.md',
        title: '项目估算（PERT）与关键路径计划（CPM）',
        stageId: 'tasks',
        kind: 'markdown',
        content: scheduleMarkdown,
      });
      tracer.registerArtifact({
        nodeId: 'planning',
        name: 'tasks.json',
        title: '任务 DAG 结构数据',
        stageId: 'tasks',
        kind: 'json',
        content: jsonPretty(taskPlan.tasks),
      });
      tracer.registerArtifact({
        nodeId: 'planning',
        name: 'review.json',
        title: '规格与任务覆盖核对',
        stageId: 'review',
        kind: 'json',
        content: jsonPretty(planReview),
      });
      coderUserPreview = buildCoderUserPrompt({
        requirements: effectiveRequirements,
        spec: specResult.spec,
        taskPlan,
        existingFiles: previousFiles,
        feedback: reworkFeedback,
      });
      tracer.finishNode('planning', {
        status: planReview.passed ? 'passed' : 'failed',
        summary: `PM 任务编排完成：${taskPlan.tasks.length} 项任务构成无环 DAG（总期望工期 ${planSchedule.totalExpectedHours}h，σ=${planSchedule.criticalPathStdDev}h，关键路径 ${planSchedule.criticalPaths[0]?.join('→') || '—'}），覆盖全部 ${planReview.requirementCount} 条需求（来源：${taskPlan.source}）。`,
        handoffToNext: buildHandoffContract({
          fromNode: 'planning',
          toNode: runDesignReview ? 'design_review' : 'coding',
          summary: runDesignReview
            ? `交接设计规格、架构设计与 ${taskPlan.tasks.length} 项任务 DAG 给前置设计评审（Checklist + 测试计划左移 + RMMM 风险管理）。`
            : `交接架构设计与 ${taskPlan.tasks.length} 项任务清单给受控工具循环 Coding Agent。`,
          artifactHashes: {
            'tasks.json': taskPlan.planRevision,
            'schedule-plan.md': digestText(scheduleMarkdown),
          },
          keyDecisions: taskPlan.tasks.map(t => `${t.id} ${t.title} [${(t.writePaths || []).join(', ')}]`),
          nextPromptPreview: coderUserPreview,
        }),
      });
      onProgress({
        phase: 'plan_ready',
        workflowTemplate: template,
        taskPlan,
        schedule: planSchedule,
        planReview,
        nodeTraces: tracer.snapshot(),
        artifacts: tracer.listArtifacts(),
        message: `PM 任务拆解完成：共 ${taskPlan.tasks.length} 项任务（总期望工期 ${planSchedule.totalExpectedHours}h，关键路径 ${planSchedule.criticalPaths[0]?.join('→') || '—'}），已生成无环任务编排图并覆盖全部需求。`,
      });
      await emitStageSnapshot('planning');
      if (needsHumanGate('planning')) return pauseForHumanGate('planning');
      if (isPauseRequested?.()) return pauseAtSafeBoundary(runDesignReview ? 'design_review' : 'coding');
    }

    // Node 4: Shift-Left Pre-Coding Design Review + Test Plan + RMMM Risk Register
    if (gfResume?.designReview) {
      designReview = gfResume.designReview;
    } else if (runDesignReview) {
      onProgress({ phase: 'design_review', workflowTemplate: template, message: '前置设计评审中（Checklist 检查 + 测试计划左移 + RMMM 风险登记册）…' });
      tracer.startNode('design_review', {
        attempt: 1,
        summary: '编码前执行正式设计评审检查清单、左移制定测试计划矩阵（Test Matrix）与 RMMM 风险表。',
        inputContext: {
          fromNode: 'planning',
          specHash: specResult.specHash,
          planRevision: taskPlan.planRevision,
          taskCount: taskPlan.tasks.length,
        },
      });
      designReview = await runDesignReviewGate({
        llm: guardedLlm('review'),
        requirements: effectiveRequirements,
        spec: specResult.spec,
        taskPlan,
        schedule: planSchedule,
        tracer,
        signal: combinedSignal,
      });
      tracer.registerArtifact({
        nodeId: 'design_review',
        name: 'design-review-report.md',
        title: '前置设计评审报告（Checklist）',
        stageId: 'review',
        kind: 'markdown',
        content: designReview.designReviewMarkdown,
      });
      tracer.registerArtifact({
        nodeId: 'design_review',
        name: 'test-plan.md',
        title: '前置测试计划与测试矩阵（测试左移）',
        stageId: 'review',
        kind: 'markdown',
        content: designReview.testPlanMarkdown,
      });
      tracer.registerArtifact({
        nodeId: 'design_review',
        name: 'risk-register.md',
        title: '主动风险登记册（RMMM）',
        stageId: 'review',
        kind: 'markdown',
        content: designReview.riskRegisterMarkdown,
      });

      // Bounded 1-round shift-left design revision if blocking architectural findings were raised
      let revisedBeforeCoding = false;
      if (designReview.verdict === 'revise' && designReview.blockingFindings.length > 0) {
        revisedBeforeCoding = true;
        tracer.log(
          'design_review',
          'warn',
          'shift_left_revise',
          `前置设计评审发现 ${designReview.blockingFindings.length} 项编码前阻塞问题，触发最多 1 轮有界设计修订。`,
          designReview.blockingFindings.map(f => `[${f.id}] ${f.title}: ${f.detail}`).join('\n'),
        );
        tracer.log('planning', 'warn', 'design_revision', `根据前置设计评审阻塞意见执行编码前 1 轮任务与架构修订。`);
        taskPlan = await generatePmTaskPlan({
          llm: guardedLlm('engineering'),
          requirements: effectiveRequirements,
          spec: specResult.spec,
          workflowTemplate: template,
          designReviewFindings: designReview.blockingFindings,
          tracer,
          signal: combinedSignal,
        });
        architectureMarkdown = renderArchitectureMarkdown(taskPlan.architecture, specResult.spec);
        tasksMarkdown = renderTasksMarkdown(taskPlan.tasks, specResult.spec);
        planSchedule = taskPlan.schedule ?? computeCpmSchedule(taskPlan.tasks);
        scheduleMarkdown = renderSchedulePlanMarkdown(planSchedule, specResult.spec);
        planReview = buildPlanReview(specResult.spec, taskPlan.tasks);
        tracer.registerArtifact({ nodeId: 'planning', name: 'architecture.md', title: '系统架构设计（修订版）', stageId: 'architecture', kind: 'markdown', content: architectureMarkdown });
        tracer.registerArtifact({ nodeId: 'planning', name: 'task.md', title: 'PM 开发任务拆解与编排（修订版）', stageId: 'tasks', kind: 'markdown', content: tasksMarkdown });
        tracer.registerArtifact({ nodeId: 'planning', name: 'schedule-plan.md', title: '项目估算（PERT）与关键路径计划（修订版）', stageId: 'tasks', kind: 'markdown', content: scheduleMarkdown });
        tracer.registerArtifact({ nodeId: 'planning', name: 'tasks.json', title: '任务 DAG 结构数据（修订版）', stageId: 'tasks', kind: 'json', content: jsonPretty(taskPlan.tasks) });
        tracer.log('design_review', 'success', 'revision_applied', `编码前设计修订已完成（新 planRevision ${taskPlan.planRevision.slice(0, 10)}），放行进入编码阶段。`);
      }
      designReview.revisedBeforeCoding = revisedBeforeCoding;

      tracer.finishNode('design_review', {
        status: 'passed',
        summary: `前置设计评审完成（Checklist ${designReview.checklist.filter(c => c.status === 'pass').length}/${designReview.checklist.length} 通过，测试矩阵 ${designReview.testPlan.testMatrix.length} 条，RMMM 风险 ${designReview.risks.length} 项${revisedBeforeCoding ? '，已完成 1 轮编码前设计修订' : ''}）。`,
        handoffToNext: buildHandoffContract({
          fromNode: 'design_review',
          toNode: 'coding',
          summary: `冻结前置设计评审结论、${designReview.testPlan.testMatrix.length} 项左移测试矩阵与高风险防护要求，交接 Coding Agent 与下游独立验收。`,
          artifactHashes: {
            'design-review-report.md': digestText(designReview.designReviewMarkdown),
            'test-plan.md': digestText(designReview.testPlanMarkdown),
            'risk-register.md': digestText(designReview.riskRegisterMarkdown),
          },
          keyDecisions: designReview.risks.slice(0, 5).map(r => `[${r.id} RE=${r.exposure}] ${r.description}`),
          constraints: designReview.testPlan.exitCriteria,
          nextPromptPreview: coderUserPreview,
        }),
      });
      onProgress({
        phase: 'design_review_ready',
        workflowTemplate: template,
        designReview: {
          verdict: designReview.verdict,
          summary: designReview.summary,
          revisedBeforeCoding,
          testMatrixCount: designReview.testPlan.testMatrix.length,
          riskCount: designReview.risks.length,
        },
        taskPlan,
        schedule: planSchedule,
        nodeTraces: tracer.snapshot(),
        artifacts: tracer.listArtifacts(),
        message: `前置设计评审完成：已生成设计评审报告、${designReview.testPlan.testMatrix.length} 项测试矩阵与 ${designReview.risks.length} 项 RMMM 风险登记册。`,
      });
      await emitStageSnapshot('design_review');
      if (needsHumanGate('design_review')) return pauseForHumanGate('design_review');
      if (isPauseRequested?.()) return pauseAtSafeBoundary('coding');
    } else {
      tracer.finishNode('design_review', {
        status: 'skipped',
        summary: workflowGraph ? '已按自定义工作流配置跳过前置设计评审。' : '轻量快速工作流（fast）跳过前置设计评审模型调用。',
      });
    }

    // Nodes 4..7: Coding & Unit Tests -> Automated API Tests -> Edge E2E -> 3-Agent Parallel Review
    for (let attemptNumber = 1; attemptNumber <= limits.maxCodeAttempts; attemptNumber += 1) {
      combinedSignal.throwIfAborted();
      const attemptId = `attempt-${attemptNumber}`;
      onProgress({ phase: 'coding', attempt: attemptNumber, maxAttempts: limits.maxCodeAttempts });
      tracer.startNode('coding', {
        attempt: attemptNumber,
        summary: attemptNumber === 1
          ? (trimmedIteration ? '基于上一版成品源码启动增量修改编码与单元自测。' : '启动受控工具循环编码 Agent 编写前后端源码与单元测试。')
          : `第 ${attemptNumber} 轮返工：结合审查阻塞缺陷与失败测试日志定向修复代码。`,
        inputContext: {
          fromNode: attemptNumber === 1 ? 'planning' : 'review',
          planRevision: taskPlan.planRevision,
          reworkFeedback: reworkFeedback || null,
          preloadedFiles: previousFiles.map(f => f.path),
        },
      });

      const coding = await runAgenticCoder({
        llm: guardedLlm('coding'),
        requirements: effectiveRequirements,
        spec: specResult.spec,
        taskPlan,
        layeredPlan: template === 'standard' && attemptNumber === 1 && !trimmedIteration && planSchedule?.layers?.length >= 2
          ? { layers: planSchedule.layers }
          : null,
        feedback: reworkFeedback,
        rootDir,
        initialFiles: previousFiles,
        baseCommit: previousCommit,
        baseWorkspace: previousWorkspace,
        executable,
        useSandbox,
        startRuntime,
        runTests,
        browserSmoke: runBrowser,
        maxTurns: limits.maxCoderTurnsPerAttempt,
        attempt: attemptNumber,
        tracer,
        signal: combinedSignal,
        onProgress: detail => {
          if (detail?.phase === 'task_status' && detail.taskStatuses) {
            latestTaskStatuses = detail.taskStatuses;
          }
          onProgress({ phase: 'coding', attempt: attemptNumber, ...detail });
        },
      });
      if (coding.taskStatuses) latestTaskStatuses = coding.taskStatuses;
      if (Array.isArray(coding.layerCommits) && coding.layerCommits.length) {
        allLayerCommits = [...allLayerCommits, ...coding.layerCommits];
      }
      if (coding.workspace) workspacesToClean.push(coding.workspace);
      if (coding.status === 'completed' && coding.candidateCommit && typeof onCheckpoint === 'function') {
        onCheckpoint({
          nodeId: 'coding',
          label: `绿地候选编码提交（第 ${attemptNumber} 轮 · ${coding.files?.length ?? 0} 文件）`,
          gitCommitSha: coding.candidateCommit,
          gitTag: `taskflow/${String(runId).slice(0, 8)}/coding-r${attemptNumber}`,
        });
      }

      if (coding.status !== 'completed') {
        tracer.finishNode('coding', {
          status: 'failed',
          summary: `第 ${attemptNumber} 轮编码未通过自检：${coding.error || 'unknown error'}`,
        });
        if (Array.isArray(acceptance.review?.bugTracker)) {
        bugTracker = acceptance.review.bugTracker;
      }

      attempts.push({
          attemptId,
          status: 'coding_failed',
          turns: coding.turns,
          candidateCommit: null,
          sourceHash: null,
          lastSelfCheck: coding.selfChecks?.at(-1) ?? null,
          error: coding.error,
        });
        return collectResult({
          status: 'failed',
          phase: 'coding',
          delivery: null,
          releaseVerification: null,
          zipBytes: null,
          error: coding.error || 'Coding agent failed to produce a working candidate.',
        });
      }

      const lastSelf = coding.selfChecks?.at(-1);
      lastStaticAudit = runStaticAudit(coding.files);
      const staticAuditName = `static-check-report-r${attemptNumber}.md`;
      tracer.registerArtifact({
        nodeId: 'coding',
        name: staticAuditName,
        title: `静态代码规范与安全扫描报告（第 ${attemptNumber} 轮）`,
        stageId: 'export',
        kind: 'markdown',
        content: renderStaticAuditMarkdown(lastStaticAudit, { attempt: attemptNumber }),
      });
      tracer.log(
        'coding',
        lastStaticAudit.passed ? 'success' : 'warn',
        'static_audit',
        `静态规范扫描完成：${lastStaticAudit.metrics.totalFiles} 文件 / ${lastStaticAudit.metrics.totalSloc} SLOC（${lastStaticAudit.metrics.kloc} KLOC），严重违规 ${lastStaticAudit.errorCount} 项、警示 ${lastStaticAudit.warnCount} 项。`,
      );
      if (attemptNumber > 1 && bugTracker.length > 0) {
        bugTracker = markBugTrackerResolvedForRework(bugTracker, attemptNumber);
      }
      tracer.finishNode('coding', {
        status: 'passed',
        summary: `第 ${attemptNumber} 轮编码与自检通过（${coding.turns} Turn，${coding.files.length} 个文件，${lastStaticAudit.metrics.totalSloc} SLOC，单测 ${lastSelf?.tests?.passed ?? 0} 通过），已冻结 Git 提交 ${coding.candidateCommit.slice(0, 8)}。`,
        testSuite: lastSelf ? {
          kind: 'unit_self_check',
          scriptArtifact: coding.files.some(f => /^tests\/.+\.test\.mjs$/u.test(f.path)) ? `unit-tests-r${attemptNumber}.test.mjs` : null,
          passed: lastSelf.tests?.passed ?? 0,
          failed: lastSelf.tests?.failed ?? 0,
          cases: [],
          failures: lastSelf.tests?.failures ?? [],
          rawLog: `Syntax checked: ${lastSelf.syntax?.checked ?? 0} files\nUnit tests: ${lastSelf.tests?.passed ?? 0} passed / ${lastSelf.tests?.failed ?? 0} failed\nRuntime smoke HTTP: ${lastSelf.smoke?.status ?? '—'}\n${lastSelf.tests?.stderr || ''}`.trim(),
        } : null,
        handoffToNext: buildHandoffContract({
          fromNode: 'coding',
          toNode: 'api_test',
          summary: `冻结候选提交 ${coding.candidateCommit}（${coding.files.length} 文件，SHA-256 ${coding.sourceHash.slice(0, 12)}），只读交接至独立自动化接口测试与端到端集成验收。`,
          artifactHashes: { sourceHash: coding.sourceHash },
          keyDecisions: coding.files.map(f => f.path),
          nextPromptPreview: `独立测试 Agent 将以只读方式读取 ${coding.files.length} 个候选文件获取路由与 data-testid，并严格依据原始需求编写 http.test.mjs 与 browser.test.mjs。`,
        }),
      });

      onProgress({ phase: 'acceptance', attempt: attemptNumber, candidateCommit: coding.candidateCommit });
      const acceptance = await runAgenticAcceptance({
        llm: {
          async chat(opts) {
            return guardedLlm(opts.role || 'verification').chat(opts);
          },
        },
        requirements: effectiveRequirements,
        spec: specResult.spec,
        testPlan: designReview?.testPlan ?? null,
        staticAudit: lastStaticAudit,
        bugTracker,
        candidateFiles: coding.files,
        candidateCommit: coding.candidateCommit,
        rootDir,
        executable,
        startRuntime,
        ...(launchBrowser ? { launchBrowser } : {}),
        runBrowser,
        parallelReviewSeats,
        maxTestRounds: limits.maxTestRoundsPerCandidate,
        previousScripts,
        attempt: attemptNumber,
        tracer,
        signal: combinedSignal,
        onProgress: detail => onProgress({ phase: 'acceptance', attempt: attemptNumber, ...detail }),
      });

      if (Array.isArray(acceptance.review?.bugTracker)) {
        bugTracker = acceptance.review.bugTracker;
      }

      attempts.push({
        attemptId,
        status: acceptance.status,
        routing: acceptance.routing,
        turns: coding.turns,
        candidateCommit: coding.candidateCommit,
        sourceHash: coding.sourceHash,
        selfCheck: lastSelf
          ? {
            ok: Boolean(lastSelf.ok),
            testsPassed: lastSelf.tests?.passed ?? 0,
            testsFailed: lastSelf.tests?.failed ?? 0,
            smokeOk: Boolean(lastSelf.smoke?.ok),
          }
          : null,
        http: {
          passed: acceptance.execution?.http?.passed ?? 0,
          failed: acceptance.execution?.http?.failed ?? 0,
          cases: acceptance.execution?.http?.cases ?? [],
          failures: acceptance.execution?.http?.failures ?? [],
          latencyStats: acceptance.execution?.http?.latencyStats ?? null,
        },
        browser: {
          passed: acceptance.execution?.browserSuite?.passed ?? 0,
          failed: acceptance.execution?.browserSuite?.failed ?? 0,
          cases: acceptance.execution?.browserSuite?.cases ?? [],
          failures: acceptance.execution?.browserSuite?.failures ?? [],
        },
        review: {
          reviewMode: acceptance.review?.reviewMode ?? 'multi_agent_parallel',
          seats: acceptance.review?.seats ?? [],
          reportArtifact: `review-report-r${attemptNumber}.md`,
          verdict: acceptance.review?.verdict ?? 'fail',
          openBlockingIssues: acceptance.review?.openBlockingIssues ?? 0,
          advisoryCount: acceptance.review?.advisories?.length ?? 0,
          metrics: acceptance.review?.metrics ?? null,
          summary: acceptance.review?.summary ?? '',
          issues: [
            ...(acceptance.review?.blockingCodeDefects ?? []),
            ...(acceptance.review?.blockingVerificationGaps ?? []),
            ...(acceptance.review?.advisories ?? []),
          ],
        },
      });

      onProgress({
        phase: 'attempt_settled',
        attempt: attemptNumber,
        attemptRecord: attempts.at(-1),
        attempts: [...attempts],
        nodeTraces: tracer.snapshot(),
        artifacts: tracer.listArtifacts(),
        usage: summarizeReceipts(allReceipts),
      });

      if (acceptance.status === 'passed' && acceptance.routing === 'accepted') {
        if (acceptance.evidenceIndex) {
          tracer.registerArtifact({
            nodeId: 'release',
            name: 'evidence-index.md',
            title: '独立验收与审查证据索引',
            stageId: 'export',
            kind: 'markdown',
            content: acceptance.evidenceIndex,
          });
        }
        tracer.startNode('release', {
          attempt: attemptNumber,
          summary: '正在原子封存交付源码 ZIP，并在全新空目录解包执行冷启动（npm start）与独立双套件复验。',
          inputContext: {
            fromNode: 'review',
            candidateCommit: coding.candidateCommit,
            sourceHash: coding.sourceHash,
            reviewReport: `review-report-r${attemptNumber}.md`,
          },
        });
        onProgress({ phase: 'sealing', attempt: attemptNumber });
        rtmReport = buildRtmMatrix({
          prd: meetingResult?.prd ?? null,
          spec: specResult.spec,
          tasks: taskPlan?.tasks ?? [],
          candidateFiles: coding.files,
          testPlan: designReview?.testPlan ?? null,
          attempts,
          review: acceptance.review,
        });
        integrationReport = buildIntegrationTestReport({
          spec: specResult.spec,
          attempts,
          testPlan: designReview?.testPlan ?? null,
          releaseVerification: null,
          apiLatencyStats: acceptance.execution?.http?.latencyStats ?? null,
        });
        pspReport = buildPspPostmortemReport({
          spec: specResult.spec,
          tasks: taskPlan?.tasks ?? [],
          nodeTraces: tracer.snapshot(),
          schedule: planSchedule,
          staticAudit: lastStaticAudit,
          bugTracker,
          attempts,
          usage: summarizeReceipts(allReceipts),
          durationMs: priorDurationMs + (Date.now() - startedAt),
        });
        const sealed = await sealAgenticDeliveryArchive({
          projectId,
          runId,
          requirements: effectiveRequirements,
          meetingMinutesMarkdown: meetingResult?.minutesMarkdown ?? null,
          prdMarkdown: meetingResult?.prdMarkdown ?? null,
          spec: specResult.spec,
          specMarkdown: specResult.specMarkdown,
          taskPlan,
          architectureMarkdown,
          tasksMarkdown,
          scheduleMarkdown,
          designReviewMarkdown: designReview?.designReviewMarkdown ?? null,
          testPlanMarkdown: designReview?.testPlanMarkdown ?? null,
          riskRegisterMarkdown: designReview?.riskRegisterMarkdown ?? null,
          reviewReportMarkdown: acceptance.reportMarkdown ?? null,
          rtmMarkdown: rtmReport.markdown,
          integrationTestReportMarkdown: integrationReport.markdown,
          pspPostmortemMarkdown: pspReport.markdown,
          files: coding.files,
          candidateCommit: coding.candidateCommit,
          acceptance,
        });
        tracer.log('release', 'info', 'seal', `已原子封存交付包（${sealed.bytes} 字节，SHA-256 ${sealed.sha256.slice(0, 12)}）。`);

        const deliveryMeta = {
          format: sealed.manifest.format,
          filename: `${projectId}-${runId.slice(0, 8)}-delivery.zip`,
          sha256: sealed.sha256,
          bytes: sealed.bytes,
          candidateCommit: coding.candidateCommit,
          sourceHash: coding.sourceHash,
          httpTestHash: acceptance.scripts.httpHash,
          browserTestHash: acceptance.scripts.browserHash,
          manifest: sealed.manifest,
        };

        let releaseVerification = null;
        if (verifyArchive) {
          onProgress({ phase: 'verifying_archive', attempt: attemptNumber });
          try {
            releaseVerification = await verifyAgenticDeliveryArchive({
              zipBytes: sealed.zipBytes,
              expectedSha256: sealed.sha256,
              outputDir: rootDir,
              executable,
              startRuntime,
              ...(launchBrowser ? { launchBrowser } : {}),
              runBrowser,
              coldStartCheck,
              signal: combinedSignal,
            });
          } catch (verifyErr) {
            releaseVerification = {
              status: 'checks_failed',
              error: verifyErr?.message || 'Clean-directory verification runtime error.',
              sourceUnchanged: true,
              terminationConfirmed: true,
            };
          }
          if (releaseVerification.status !== 'checks_passed') {
            const failMsg = formatArchiveVerificationFailure(releaseVerification);
            tracer.finishNode('release', { status: 'failed', summary: failMsg });
            return collectResult({
              status: 'failed',
              phase: 'verifying_archive',
              delivery: deliveryMeta,
              releaseVerification,
              zipBytes: sealed.zipBytes,
              error: failMsg,
            });
          }
          tracer.log(
            'release',
            'success',
            'cold_start',
            `干净目录复验通过：冷启动 ${releaseVerification.coldStart?.skipped ? '跳过' : `HTTP ${releaseVerification.coldStart?.httpStatus} / STOP_CONFIRMED`}，HTTP ${releaseVerification.http?.passed ?? 0} 通过，Edge ${releaseVerification.browserSuite?.passed ?? 0} 通过。`,
          );
        }

        // Refresh integration & PSP reports with final cold-start verification & timing and register on release node
        integrationReport = buildIntegrationTestReport({
          spec: specResult.spec,
          attempts,
          testPlan: designReview?.testPlan ?? null,
          releaseVerification,
          apiLatencyStats: acceptance.execution?.http?.latencyStats ?? null,
        });
        tracer.finishNode('release', {
          status: 'passed',
          summary: `交付包复验通过并开放下载（SHA-256 ${sealed.sha256.slice(0, 12)}，RTM 验证覆盖率 ${rtmReport.summary.verificationPassPct}%，支持一键在线预览与增量迭代）。`,
        });
        pspReport = buildPspPostmortemReport({
          spec: specResult.spec,
          tasks: taskPlan?.tasks ?? [],
          nodeTraces: tracer.snapshot(),
          schedule: planSchedule,
          staticAudit: lastStaticAudit,
          bugTracker,
          attempts,
          usage: summarizeReceipts(allReceipts),
          durationMs: priorDurationMs + (Date.now() - startedAt),
        });
        tracer.registerArtifact({
          nodeId: 'release',
          name: 'rtm-matrix.md',
          title: '全链路需求追踪矩阵（RTM）',
          stageId: 'export',
          kind: 'markdown',
          content: rtmReport.markdown,
        });
        tracer.registerArtifact({
          nodeId: 'release',
          name: 'integration-test-report.md',
          title: '集成测试报告（4 层验收）',
          stageId: 'export',
          kind: 'markdown',
          content: integrationReport.markdown,
        });
        tracer.registerArtifact({
          nodeId: 'release',
          name: 'psp-postmortem.md',
          title: 'PSP 过程度量与 Postmortem 复盘',
          stageId: 'export',
          kind: 'markdown',
          content: pspReport.markdown,
        });

        return collectResult({
          status: 'completed',
          phase: 'completed',
          delivery: deliveryMeta,
          releaseVerification,
          zipBytes: sealed.zipBytes,
          error: null,
        });
      }

      if (acceptance.stalled || acceptance.routing === 'stalled') {
        return collectResult({
          status: 'failed',
          phase: 'acceptance',
          delivery: null,
          releaseVerification: null,
          zipBytes: null,
          error: 'Acceptance stalled on the same unresolved verification issue across 2 consecutive rounds.',
        });
      }

      const sig = defectSignature(acceptance);
      if (lastDefectSig && lastDefectSig === sig) {
        return collectResult({
          status: 'failed',
          phase: 'acceptance',
          delivery: null,
          releaseVerification: null,
          zipBytes: null,
          error: `Stalled: identical blocking defects repeated across 2 consecutive attempts (${sig}).`,
        });
      }
      lastDefectSig = sig;
      previousFiles = coding.files;
      previousCommit = coding.candidateCommit;
      previousWorkspace = coding.workspace;
      previousScripts = (acceptance.review?.blockingVerificationGaps?.length ?? 0) > 0 ? null : acceptance.scripts;
      reworkFeedback = {
        attempt: attemptNumber,
        blockingIssues: acceptance.review?.blockingCodeDefects ?? [],
        httpFailures: acceptance.execution?.http?.failures ?? [],
        browserFailures: acceptance.execution?.browserSuite?.failures ?? [],
      };
    }

    return collectResult({
      status: 'failed',
      phase: 'acceptance',
      delivery: null,
      releaseVerification: null,
      zipBytes: null,
      error: `Reached max coding attempts (${limits.maxCodeAttempts}) without passing independent acceptance.`,
    });
  } catch (cause) {
    return collectResult({
      status: 'failed',
      phase: 'error',
      delivery: null,
      releaseVerification: null,
      zipBytes: null,
      error: cause?.message ?? 'Agentic delivery failed.',
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    await Promise.allSettled(workspacesToClean.map(dir => cleanupWorkspace(dir)));
  }
}

export function createAgenticDeliveryService(options = {}) {
  return createBaseAgenticDeliveryService({
    budget: AGENTIC_BUDGET,
    ...options,
    runDelivery: options.runDelivery ?? runAgenticDelivery,
  });
}
