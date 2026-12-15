import { metricSources, nodeRequirements } from '../requirements-context.mjs';
import { extractJsonObject } from '../llm.mjs';
import { buildHandoffContract, digestText } from '../context.mjs';
import { deriveBaseline, bindDesign } from '../spec/design-basis.mjs';
import { specJson, toRequirementsSpec } from '../spec/requirements.mjs';
import { normalizeSpec, renderSpecMarkdown } from '../planning.mjs';
import { evaluateRequirementCoverage, renderRequirementCoverageMarkdown } from '../requirement-coverage.mjs';
import { requestDesignSpec } from '../spec/request.mjs';
import { useOutline } from '../spec/intake.mjs';
import { runOutlineStage } from '../spec/outline.mjs';
import { buildPmPlanMessages } from '../prompts/planning.mjs';
import { emitStageSnapshot, jsonPretty, pauseAtSafeBoundary, pauseForHumanGate } from './context.mjs';
import { isNodeEnabledInGraph } from '../workflow/node-registry.mjs';

async function generateDesignSpec({ llm, requirements, meeting = null, tracer = null, signal, design, stackProfile = null }) {
  const res = await requestDesignSpec({ llm, requirements, meeting, tracer, signal, design, stackProfile });
  const parsed = extractJsonObject(res.content);
  const { spec, specHash } = normalizeSpec(parsed, requirements, metricSources(requirements, meeting));
  return { spec, specHash, specMarkdown: renderSpecMarkdown(spec, requirements), receipt: res.receipt };
}

function startSpecNodeTrace(ctx) {
  ctx.onProgress({
    phase: 'spec',
    workflowTemplate: ctx.template,
    message: ctx.trimmedIteration ? '正在结合用户修改意见更新设计规格…' : '正在基于需求基线生成结构化设计规格…',
  });
  const meeting = ctx.meetingResult;
  ctx.tracer.startNode('spec', {
    attempt: 1,
    summary: meeting?.mode === 'source'
      ? '按原文编号生成共享规则、接口索引与核心业务流程。'
      : meeting
        ? '读取多角色会议收敛 PRD 基线与原文快照，生成结构化设计规格（spec.md / spec.json）。'
        : '读取原始需求快照，生成结构化设计规格（spec.md / spec.json）。',
    inputContext: {
      fromNode: meeting ? 'meeting' : 'intake',
      requirementHash: ctx.reqHash,
      prdHash: meeting?.prdHash ?? null,
      srsHash: meeting?.prd ? digestText(specJson(toRequirementsSpec(meeting))) : null,
      prdItems: meeting?.prd?.inScope?.length ?? 0,
    },
  });
}

function attachSpecCoverage(ctx, specResult, rawRequirements) {
  const coverage = evaluateRequirementCoverage(rawRequirements, {
    spec: specResult.spec,
    prd: ctx.meetingResult?.prd ?? null,
  });
  specResult.requirementCoverage = coverage;
  ctx.requirementCoverage = coverage;
  const section = renderRequirementCoverageMarkdown(coverage);
  if (section) {
    specResult.specMarkdown = `${specResult.specMarkdown || ''}\n${section}`;
  }
  if (coverage.uncoveredCount > 0) {
    const preview = coverage.uncoveredClauses.slice(0, 5).map(c => `[${c.id}] ${c.text.slice(0, 80)}`).join('；');
    ctx.tracer.log('spec', 'warn', 'spec_coverage_gap', `原始需求有 ${coverage.uncoveredCount}/${coverage.totalTrackableClauses} 条业务条款尚未映射进结构化规格：${preview}`);
  }
}

function finalizeSpecNodeTrace(ctx, specResult) {
  const markdown = ctx.tracer.registerArtifact({
    nodeId: 'spec',
    name: 'spec.md',
    title: '设计规格说明书',
    stageId: 'spec',
    kind: 'markdown',
    content: specResult.specMarkdown,
  });
  const json = ctx.tracer.registerArtifact({
    nodeId: 'spec',
    name: 'spec.json',
    title: '结构化设计规格（JSON）',
    stageId: 'spec',
    kind: 'json',
    content: jsonPretty(specResult.spec),
  });
  const pmPromptPreview = buildPmPlanMessages({
    requirements: nodeRequirements(ctx, 'spec'),
    spec: specResult.spec,
  })[1]?.content ?? '';
  ctx.tracer.finishNode('spec', {
    status: 'passed',
    proof: { count: specResult.spec.requirements.length, clauseIds: specResult.spec.requirements.map(r => r.id),
      uncovered: specResult.requirementCoverage?.uncoveredCount },
    summary: `设计规格已生成：${specResult.spec.requirements.length} 条需求条款、${specResult.spec.apiRoutes.length} 条接口契约、持久化=${specResult.spec.persistenceRequired ? 'SQLite' : '轻量'}。`,
    handoffToNext: buildHandoffContract({
      fromNode: 'spec',
      toNode: 'planning',
      summary: `交接结构化设计规格（${specResult.spec.requirements.length} 条 REQ）给 PM 架构与任务编排 Agent。`,
      artifactHashes: {
        'spec.json': json.sha256,
        'spec.md': markdown.sha256,
        ...(specResult.spec.designBasis ? { 'design-base.json': specResult.spec.designBasis.sha256 } : {}),
      },
      keyDecisions: specResult.spec.apiRoutes.slice(0, 12),
      nextPromptPreview: pmPromptPreview,
    }),
  });
  ctx.onProgress({
    phase: 'spec_ready',
    workflowTemplate: ctx.template,
    spec: specResult.spec,
    specHash: specResult.specHash,
    requirementCoverage: specResult.requirementCoverage ?? null,
    nodeTraces: ctx.tracer.snapshot(),
    artifacts: ctx.tracer.listArtifacts(),
    message: `设计规格已生成（${specResult.spec.requirements.length} 条需求条款）。`,
  });
}

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const specNode = {
  id: 'spec',

  shouldRun(ctx) {
    if (!isNodeEnabledInGraph(ctx?.workflowGraph, 'spec', true)) return false;
    return !ctx.gfResume?.specResult;
  },

  async run(ctx) {
    startSpecNodeTrace(ctx);
    let specResult;
    try {
      const design = deriveBaseline(ctx.tracer, ctx.meetingResult);
      specResult = useOutline(ctx) ? await runOutlineStage(ctx, design) : await generateDesignSpec({
        design,
        llm: ctx.guardedLlm('spec'),
        requirements: nodeRequirements(ctx, 'spec'),
        meeting: ctx.meetingResult,
        tracer: ctx.tracer,
        signal: ctx.combinedSignal,
        stackProfile: ctx.stackProfile ?? null,
      });
      bindDesign(specResult, design);
      attachSpecCoverage(ctx, specResult, nodeRequirements(ctx, 'spec'));
    } catch (error) {
      ctx.tracer.finishNode('spec', { status: 'failed', summary: error.message });
      throw error;
    }
    ctx.specResult = specResult;
    finalizeSpecNodeTrace(ctx, specResult);
    await emitStageSnapshot(ctx, 'spec');
    if (ctx.needsHumanGate('spec')) {
      ctx.terminalResult = pauseForHumanGate(ctx, 'spec');
      return ctx;
    }
    if (ctx.isPauseRequested?.()) {
      ctx.terminalResult = pauseAtSafeBoundary(ctx, 'planning');
    }
    return ctx;
  },
};
