import { checkSpecAttempt } from '../spec/coverage-repair.mjs';
import { metricSources, nodeRequirements } from '../requirements-context.mjs';
import { extractJsonObject } from '../llm.mjs';
import { buildHandoffContract, digestText } from '../context.mjs';
import { deriveBaseline, bindDesign } from '../spec/design-basis.mjs';
import { specJson, toRequirementsSpec } from '../spec/requirements.mjs';
import { normalizeSpec, renderSpecMarkdown } from '../planning.mjs';
import { evaluateRequirementCoverage, renderRequirementCoverageMarkdown } from '../requirement-coverage.mjs';
import { requestDesignSpec, requestSpecCoveragePatch, requestSpecPrdRepair } from '../spec/request.mjs';
import { freezeHttpPlanForSpec } from '../design-review.mjs';
import { useOutline } from '../spec/intake.mjs';
import { runOutlineStage } from '../spec/outline.mjs';
import { buildPmPlanMessages } from '../prompts/planning.mjs';
import { sourceLinks } from '../spec/source-links.mjs';
import { emitStageSnapshot, jsonPretty, pauseAtSafeBoundary, pauseForHumanGate } from './context.mjs';
import { isNodeEnabledInGraph } from '../workflow/node-registry.mjs';

function sourceItemCoveredBySpec(item, spec) {
  const text = String(item?.requirement || '').trim();
  if (!text) return true;
  const coverage = evaluateRequirementCoverage(text, { spec });
  if (coverage.totalTrackableClauses === 0) return true;
  return coverage.uncoveredCount === 0;
}

function findUnmappedSourcePrdItems(prdItems, spec, reqs, nfrs) {
  const verified = prdItems.filter(item => item.evidenceVerified === true && item.sourceBasis === item.requirement);
  if (!verified.length) return [];
  const linked = sourceLinks(verified, reqs);
  for (const item of verified) if (item.originalReqId) linked.set(item.originalReqId, item.id);
  const covered = new Set(linked.values());
  for (const row of [...reqs, ...nfrs]) if (row?.prdId) covered.add(row.prdId);
  return verified.filter(p => !covered.has(p.id) && !sourceItemCoveredBySpec(p, spec));
}

export function findUnmappedPrdItems(spec, meeting) {
  const prdItems = Array.isArray(meeting?.prd?.inScope) ? meeting.prd.inScope.filter(p => p?.id) : [];
  if (!prdItems.length) return [];
  const reqs = Array.isArray(spec?.requirements) ? spec.requirements : [];
  const nfrs = Array.isArray(spec?.nonFunctionalRequirements) ? spec.nonFunctionalRequirements : [];
  if (meeting?.mode === 'source') return findUnmappedSourcePrdItems(prdItems, spec, reqs, nfrs);
  if (!reqs.some(r => Boolean(r?.prdId)) && prdItems.length <= 1) return [];
  const norm = v => String(v || '').trim().toLowerCase();
  const mappedIds = new Set([...reqs, ...nfrs].map(r => r?.prdId).filter(Boolean));
  const mappedTitles = new Set(reqs.map(r => norm(r?.title)).filter(Boolean));
  return prdItems.filter(p => !mappedIds.has(p.id) && !mappedTitles.has(norm(p.title)));
}

function nextSequentialId(items, prefix) {
  let max = 0;
  const re = new RegExp(`^${prefix}-(\\d+)$`, 'u');
  for (const item of items) {
    const match = re.exec(String(item?.id || '').trim());
    if (match) max = Math.max(max, Number(match[1]));
  }
  return () => {
    max += 1;
    return `${prefix}-${String(max).padStart(3, '0')}`;
  };
}

function mergeUniqueStrings(base = [], additions = []) {
  const seen = new Set(base.map(v => String(v || '').trim()).filter(Boolean));
  const merged = [...base];
  for (const item of Array.isArray(additions) ? additions : []) {
    const text = String(item || '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    merged.push(text);
  }
  return merged;
}

function normalizeAddedRequirement(item, reqById, allocReq) {
  if (!item || typeof item !== 'object') return null;
  const candidate = typeof item.id === 'string' ? item.id.trim() : '';
  const id = /^REQ-\d+$/u.test(candidate) && !reqById.has(candidate) ? candidate : allocReq();
  const description = String(item.description || item.title || '').trim();
  if (!description) return null;
  return { ...item, id, title: String(item.title || description).trim(), description };
}

function applyRequirementPatch(merged, patchParsed) {
  const reqs = Array.isArray(merged.requirements) ? merged.requirements : [];
  const reqById = new Map(reqs.map(r => [r.id, r]));
  for (const link of Array.isArray(patchParsed.prdLinks) ? patchParsed.prdLinks : []) {
    const target = reqById.get(String(link?.reqId || '').trim());
    const prdId = String(link?.prdId || '').trim();
    if (target && prdId && !target.prdId) target.prdId = prdId;
  }
  const allocReq = nextSequentialId(reqs, 'REQ');
  for (const item of Array.isArray(patchParsed.additions) ? patchParsed.additions : []) {
    const entry = normalizeAddedRequirement(item, reqById, allocReq);
    if (!entry) continue;
    reqs.push(entry);
    reqById.set(entry.id, entry);
  }
  merged.requirements = reqs;
  return { reqs, reqById };
}

function buildOutlineRouteEntry(row, count, reqs, reqById) {
  const method = String(row?.method || '').toUpperCase().trim();
  const routePath = String(row?.path || '').trim();
  if (!method || !routePath) return null;
  const owner = reqById.has(row.owner) ? row.owner : (reqs.at(-1)?.id || 'REQ-001');
  return {
    id: `EP-${String(count + 1).padStart(3, '0')}`,
    method,
    path: routePath,
    owner,
    intent: String(row.intent || routePath).trim(),
  };
}

function applyOutlinePatch(merged, patchParsed, reqs, reqById) {
  if (!merged.sliceOutline) return;
  if (Array.isArray(patchParsed.sharedRules)) {
    merged.sliceOutline.sharedRules = mergeUniqueStrings(merged.sliceOutline.sharedRules, patchParsed.sharedRules);
  }
  if (!Array.isArray(patchParsed.apiIndex) || !patchParsed.apiIndex.length) return;
  const existingRoutes = Array.isArray(merged.sliceOutline.routes) ? merged.sliceOutline.routes : [];
  const routeKeys = new Set(existingRoutes.map(r => `${r.method} ${r.path}`));
  for (const row of patchParsed.apiIndex) {
    const ep = buildOutlineRouteEntry(row, existingRoutes.length, reqs, reqById);
    if (!ep || routeKeys.has(`${ep.method} ${ep.path}`)) continue;
    routeKeys.add(`${ep.method} ${ep.path}`);
    existingRoutes.push(ep);
    merged.apiRoutes = mergeUniqueStrings(merged.apiRoutes, [`${ep.method} ${ep.path} [${ep.owner}] ${ep.intent}`]);
  }
  merged.sliceOutline.routes = existingRoutes;
}

function appendPatchedNfrs(merged, rawNfrs) {
  if (!Array.isArray(rawNfrs) || !rawNfrs.length) return;
  const nfrs = Array.isArray(merged.nonFunctionalRequirements) ? merged.nonFunctionalRequirements : [];
  const allocNfr = nextSequentialId(nfrs, 'NFR');
  for (const nfr of rawNfrs) {
    if (!nfr || typeof nfr !== 'object') continue;
    const candidate = typeof nfr.id === 'string' ? nfr.id.trim() : '';
    const id = /^NFR-\d+$/u.test(candidate) ? candidate : allocNfr();
    nfrs.push({ ...nfr, id });
  }
  merged.nonFunctionalRequirements = nfrs;
}

function mergeSpecPatch(baseSpec, patchParsed) {
  if (!patchParsed || typeof patchParsed !== 'object') return baseSpec;
  const isPatchShape = Array.isArray(patchParsed.additions) || Array.isArray(patchParsed.prdLinks);
  if (!isPatchShape && Array.isArray(patchParsed.requirements) && patchParsed.requirements.length) return patchParsed;
  const merged = structuredClone(baseSpec);
  const { reqs, reqById } = applyRequirementPatch(merged, patchParsed);
  appendPatchedNfrs(merged, patchParsed.nonFunctionalRequirements);
  for (const field of ['apiRoutes', 'dataModel', 'edgeCases']) {
    if (Array.isArray(patchParsed[field])) merged[field] = mergeUniqueStrings(merged[field], patchParsed[field]);
  }
  if (typeof patchParsed.summary === 'string' && patchParsed.summary.trim() && !merged.summary) {
    merged.summary = patchParsed.summary.trim();
  }
  applyOutlinePatch(merged, patchParsed, reqs, reqById);
  return merged;
}

async function ensurePrdMapped({ llm, requirements, meeting, tracer, signal, design, stackProfile, includeHttpTestPlan, parsed, spec, specHash, res }) {
  const missing = findUnmappedPrdItems(spec, meeting);
  if (!missing.length) return { parsed, spec, specHash, res };
  const label = missing.map(p => `${p.id}（${p.title || p.id}）`).join('、');
  tracer?.log('spec', 'warn', 'spec_prd_gap', `设计规格遗漏已批准的 PRD 条目：${label}，立即发起一次增量映射补齐。`);
  const repairedRes = await requestSpecPrdRepair({
    llm, requirements, meeting, tracer, signal, design, stackProfile, includeHttpTestPlan,
    missingPrdItems: missing, previousSpec: spec, previousContent: res?.content || '',
  });
  const repairedParsed = extractJsonObject(repairedRes.content);
  const mergedInput = mergeSpecPatch(spec, repairedParsed);
  const normalized = normalizeSpec(mergedInput, requirements, metricSources(requirements, meeting));
  if (spec?.sliceOutline && !normalized.spec.sliceOutline) {
    normalized.spec.sliceOutline = mergedInput.sliceOutline ?? spec.sliceOutline;
  }
  const remaining = findUnmappedPrdItems(normalized.spec, meeting);
  if (remaining.length) {
    const rest = remaining.map(p => `${p.id}（${p.title || p.id}）`).join('、');
    throw new Error(`设计规格补齐后仍遗漏已批准的 PRD 条目（${rest}），已提前阻断，避免后续无效研发。`);
  }
  return { parsed: mergedInput, spec: normalized.spec, specHash: normalized.specHash, res: repairedRes };
}

async function generateDesignSpec({ coverageFeedback, llm, requirements, meeting = null, tracer = null, signal, design, stackProfile = null, runDesignReview }) {
  const includeHttpTestPlan = !runDesignReview && stackProfile?.runtimeAdapter === 'http-process';
  const res = await requestDesignSpec({ coverageFeedback, llm, requirements, meeting, tracer, signal, design, stackProfile, includeHttpTestPlan });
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

async function draftWithCoverage(ctx, design, feedback = '') {
  const isOutline = useOutline(ctx);
  let specResult = isOutline ? await runOutlineStage(ctx, design, feedback) : await generateDesignSpec({
    design, coverageFeedback: feedback,
    llm: ctx.guardedLlm('spec'),
    requirements: nodeRequirements(ctx, 'spec'),
    meeting: ctx.meetingResult,
    tracer: ctx.tracer,
    signal: ctx.combinedSignal,
    stackProfile: ctx.stackProfile ?? null,
    runDesignReview: ctx.runDesignReview,
  });
  if (isOutline && findUnmappedPrdItems(specResult.spec, ctx.meetingResult).length) {
    const mapped = await ensurePrdMapped({
      llm: ctx.guardedLlm('spec'),
      requirements: nodeRequirements(ctx, 'spec'),
      meeting: ctx.meetingResult,
      tracer: ctx.tracer,
      signal: ctx.combinedSignal,
      design,
      stackProfile: ctx.stackProfile ?? null,
      includeHttpTestPlan: false,
      parsed: specResult.spec,
      spec: specResult.spec,
      specHash: specResult.specHash,
      res: null,
    });
    specResult = {
      ...specResult,
      spec: mapped.spec,
      specHash: mapped.specHash,
      specMarkdown: renderSpecMarkdown(mapped.spec, nodeRequirements(ctx, 'spec')),
    };
  }
  bindDesign(specResult, design);
  attachSpecCoverage(ctx, specResult, nodeRequirements(ctx, 'spec'));
  return specResult;
}

async function patchSpecCoverage(ctx, specResult, design, feedback) {
  const requirements = nodeRequirements(ctx, 'spec');
  const isOutline = Boolean(specResult?.spec?.sliceOutline);
  const patchedRes = await requestSpecCoveragePatch({
    llm: ctx.guardedLlm('spec'),
    signal: ctx.combinedSignal,
    tracer: ctx.tracer,
    existingSpec: specResult.spec,
    coverageFeedback: feedback,
    isOutline,
  });
  const patchParsed = extractJsonObject(patchedRes.content);
  const mergedInput = mergeSpecPatch(specResult.spec, patchParsed);
  const normalized = normalizeSpec(mergedInput, requirements, metricSources(requirements, ctx.meetingResult));
  if (specResult.spec?.sliceOutline && !normalized.spec.sliceOutline) {
    normalized.spec.sliceOutline = mergedInput.sliceOutline ?? specResult.spec.sliceOutline;
  }
  const nextResult = {
    ...specResult,
    spec: normalized.spec,
    specHash: normalized.specHash,
    specMarkdown: renderSpecMarkdown(normalized.spec, requirements),
    receipt: patchedRes.receipt ?? specResult.receipt,
  };
  bindDesign(nextResult, design);
  attachSpecCoverage(ctx, nextResult, requirements);
  return nextResult;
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
      const attempts = new Set();
      specResult = await draftWithCoverage(ctx, design);
      const feedback = checkSpecAttempt(attempts, ctx.requirementCoverage);
      if (feedback) {
        ctx.tracer.log('spec', 'warn', 'spec_coverage_repair', feedback);
        specResult = await patchSpecCoverage(ctx, specResult, design, feedback);
        checkSpecAttempt(attempts, ctx.requirementCoverage, true);
      }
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
