import { metricSources, nodeRequirements } from '../requirements-context.mjs';
import { extractJsonObject } from '../llm.mjs';
import { buildHandoffContract, digestText } from '../context.mjs';
import { deriveBaseline, bindDesign } from '../spec/design-basis.mjs';
import { specJson, toRequirementsSpec } from '../spec/requirements.mjs';
import { normalizeSpec, renderSpecMarkdown } from '../planning.mjs';
import { evaluateRequirementCoverage, renderRequirementCoverageMarkdown } from '../requirement-coverage.mjs';
import { requestDesignSpec, requestSpecPrdRepair } from '../spec/request.mjs';
import { freezeHttpPlanForSpec } from '../design-review.mjs';
import { useOutline } from '../spec/intake.mjs';
import { runOutlineStage } from '../spec/outline.mjs';
import { buildPmPlanMessages } from '../prompts/planning.mjs';
import { sourceLinks } from '../spec/source-links.mjs';
import { emitStageSnapshot, jsonPretty, pauseAtSafeBoundary, pauseForHumanGate } from './context.mjs';
import { isNodeEnabledInGraph } from '../workflow/node-registry.mjs';

export function findUnmappedPrdItems(spec, meeting) {
  const prdItems = Array.isArray(meeting?.prd?.inScope) ? meeting.prd.inScope.filter(p => p?.id) : [];
  if (!prdItems.length) return [];
  const reqs = Array.isArray(spec?.requirements) ? spec.requirements : [];
  if (meeting?.mode === 'source') {
    const verified = prdItems.filter(item => item.evidenceVerified === true && item.sourceBasis === item.requirement);
    if (!verified.length) return [];
    const linked = sourceLinks(verified, reqs);
    for (const item of verified) if (item.originalReqId) linked.set(item.originalReqId, item.id);
    const covered = new Set(linked.values());
    return verified.filter(p => !covered.has(p.id));
  }
  const hasExplicitLinks = reqs.some(r => Boolean(r?.prdId));
  if (!hasExplicitLinks && prdItems.length <= 1) return [];
  const norm = v => String(v || '').trim().toLowerCase();
  const mappedIds = new Set(reqs.map(r => r?.prdId).filter(Boolean));
  const mappedTitles = new Set(reqs.map(r => norm(r?.title)).filter(Boolean));
  return prdItems.filter(p => !mappedIds.has(p.id) && !mappedTitles.has(norm(p.title)));
}

async function ensurePrdMapped({ llm, requirements, meeting, tracer, signal, design, stackProfile, includeHttpTestPlan, parsed, spec, specHash, res }) {
  const missing = findUnmappedPrdItems(spec, meeting);
  if (!missing.length) return { parsed, spec, specHash, res };
  const label = missing.map(p => `${p.id}（${p.title || p.id}）`).join('、');
  tracer?.log('spec', 'warn', 'spec_prd_gap', `设计规格遗漏已批准的 PRD 条目：${label}，立即发起一次定向补齐。`);
  const repairedRes = await requestSpecPrdRepair({
    llm, requirements, meeting, tracer, signal, design, stackProfile, includeHttpTestPlan,
    missingPrdItems: missing, previousContent: res.content,
  });
  const repairedParsed = extractJsonObject(repairedRes.content);
  const normalized = normalizeSpec(repairedParsed, requirements, metricSources(requirements, meeting));
  const remaining = findUnmappedPrdItems(normalized.spec, meeting);
  if (remaining.length) {
    const rest = remaining.map(p => `${p.id}（${p.title || p.id}）`).join('、');
    throw new Error(`设计规格补齐后仍遗漏已批准的 PRD 条目（${rest}），已提前阻断，避免后续无效研发。`);
  }
  return { parsed: repairedParsed, spec: normalized.spec, specHash: normalized.specHash, res: repairedRes };
}

async function generateDesignSpec({ llm, requirements, meeting = null, tracer = null, signal, design, stackProfile = null, runDesignReview }) {
  const includeHttpTestPlan = !runDesignReview && stackProfile?.runtimeAdapter === 'http-process';
  const res = await requestDesignSpec({ llm, requirements, meeting, tracer, signal, design, stackProfile, includeHttpTestPlan });
  const parsed = extractJsonObject(res.content);
  const { spec, specHash } = normalizeSpec(parsed, requirements, metricSources(requirements, meeting));
  const verified = await ensurePrdMapped({
    llm, requirements, meeting, tracer, signal, design, stackProfile, includeHttpTestPlan, parsed, spec, specHash, res,
  });
  const plan = includeHttpTestPlan
    ? freezeHttpPlanForSpec({ parsed: verified.parsed, spec: verified.spec, prd: meeting?.prd, stackProfile, requirements })
    : {};
  return { spec: verified.spec, specHash: verified.specHash, ...plan, specMarkdown: renderSpecMarkdown(verified.spec, requirements), receipt: verified.res.receipt };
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

function backfillMinorUncoveredClauses(specResult, coverage) {
  const ratio = Number(coverage?.coverageRatio ?? 0);
  if (!specResult?.spec || !coverage || coverage.uncoveredCount <= 0 || coverage.uncoveredCount > 3 || ratio < 0.85) {
    return false;
  }
  const nfrs = Array.isArray(specResult.spec.nonFunctionalRequirements) ? specResult.spec.nonFunctionalRequirements : [];
  specResult.spec.nonFunctionalRequirements = nfrs;
  const existingIds = new Set(nfrs.map(item => item?.id));
  let added = false;
  for (const clause of coverage.uncoveredClauses) {
    const id = `NFR-${clause.id}`;
    if (existingIds.has(id)) continue;
    nfrs.push({
      id,
      category: 'quality',
      requirement: clause.text,
      metric: '原文约束保真覆盖',
      testableClause: clause.text,
    });
    existingIds.add(id);
    added = true;
  }
  return added;
}

function attachSpecCoverage(ctx, specResult, rawRequirements) {
  let coverage = evaluateRequirementCoverage(rawRequirements, {
    spec: specResult.spec,
    prd: ctx.meetingResult?.prd ?? null,
  });
  for (let pass = 0; pass < 2; pass += 1) {
    if (!backfillMinorUncoveredClauses(specResult, coverage)) break;
    coverage = evaluateRequirementCoverage(rawRequirements, {
      spec: specResult.spec,
      prd: ctx.meetingResult?.prd ?? null,
    });
  }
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
  if (specResult.httpTestPlan) ctx.tracer.registerArtifact({
    nodeId: 'spec', name: 'test-plan.md', title: 'HTTP 业务验收计划', stageId: 'spec',
    kind: 'markdown', content: specResult.testPlanMarkdown,
  });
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
        ...(specResult.httpTestPlan ? { 'test-plan.md': digestText(specResult.testPlanMarkdown) } : {}),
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
        runDesignReview: ctx.runDesignReview,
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
