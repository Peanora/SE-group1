import { extractJsonObject } from '../llm.mjs';
import { buildHandoffContract, digestText } from '../context.mjs';
import { emitStageSnapshot, jsonPretty } from './context.mjs';

function toStringList(value, maxItems = 40) {
  if (!Array.isArray(value)) return [];
  return [...new Set(
    value
      .map(item => String(item ?? '').trim())
      .filter(Boolean),
  )].slice(0, maxItems);
}

function buildChangeImpactMessages(ctx) {
  const existingPaths = ctx.previousFiles.map(f => f.path);
  const lockedTests = ctx.regressionBaseline?.unitTests?.map(t => t.path) ?? [];
  return [
    {
      role: 'system',
      content: [
        'You are a Change Impact Analyst for an incremental software iteration.',
        'Given the existing repository file list, previous requirements, and the user\'s incremental change request,',
        'produce a concise JSON change impact scope to constrain the Coding Agent so it does NOT rewrite unrelated files.',
        'Output strict JSON ONLY with keys:',
        '{',
        '  "affectedFiles": string[],',
        '  "newFiles": string[],',
        '  "untouchedFilesNote": string,',
        '  "modifiedRequirements": string[],',
        '  "updatedRegressionExpectations": string[]',
        '}',
        'Rules:',
        '- affectedFiles must only list existing files that truly need edits.',
        '- updatedRegressionExpectations must ONLY list specific existing regression test names/paths whose expected behavior intentionally changes due to the new requirement; otherwise leave it as [].',
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify({
        incrementalChangeRequest: ctx.trimmedIteration,
        existingFiles: existingPaths,
        lockedRegressionUnitTests: lockedTests,
        hasLockedHttpAcceptance: Boolean(ctx.regressionBaseline?.httpTestCode),
        specRequirementIds: (ctx.specResult?.spec?.requirements ?? []).map(r => `${r.id}: ${r.title}`),
      }, null, 2),
    },
  ];
}

function normalizeChangeImpact(raw, existingPaths) {
  const existingSet = new Set(existingPaths);
  const rawAffected = toStringList(raw?.affectedFiles, 60);
  const affectedFiles = rawAffected.filter(p => existingSet.has(p));
  const fallbackAffected = affectedFiles.length
    ? affectedFiles
    : (existingSet.has('src/app.mjs') ? ['src/app.mjs'] : existingPaths.slice(0, 3));
  const newFiles = toStringList(raw?.newFiles, 30).filter(p => !existingSet.has(p));
  const untouchedFilesNote = typeof raw?.untouchedFilesNote === 'string' && raw.untouchedFilesNote.trim()
    ? raw.untouchedFilesNote.trim().slice(0, 600)
    : 'Preserve all existing routes, persistence schemas, and unrelated files outside affectedFiles.';
  return {
    affectedFiles: fallbackAffected,
    newFiles,
    untouchedFilesNote,
    modifiedRequirements: toStringList(raw?.modifiedRequirements, 30),
    updatedRegressionExpectations: toStringList(raw?.updatedRegressionExpectations, 30),
  };
}

function attachChangeImpactToFeedback(ctx, impact) {
  const base = ctx.reworkFeedback && typeof ctx.reworkFeedback === 'object'
    ? ctx.reworkFeedback
    : { mode: 'user_iteration', instructions: ctx.trimmedIteration };
  ctx.reworkFeedback = {
    ...base,
    changeImpact: impact,
    guidance: `${base.guidance || ''}\nRestrict edits primarily to changeImpact.affectedFiles (${impact.affectedFiles.join(', ')}) and newFiles (${impact.newFiles.join(', ') || 'none'}). ${impact.untouchedFilesNote}`.trim(),
  };
}

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const changeImpactNode = {
  id: 'change_impact',

  shouldRun(ctx) {
    return Boolean(ctx.trimmedIteration) && !ctx.terminalResult && !ctx.gfResume?.changeImpact;
  },

  onSkip(ctx) {
    if (ctx.gfResume?.changeImpact) {
      ctx.changeImpact = ctx.gfResume.changeImpact;
      attachChangeImpactToFeedback(ctx, ctx.changeImpact);
    }
    return ctx;
  },

  async run(ctx) {
    const existingPaths = ctx.previousFiles.map(f => f.path);
    ctx.onProgress({
      phase: 'change_impact',
      workflowTemplate: ctx.template,
      message: '正在分析增量变更影响范围与回归保护清单…',
    });
    ctx.tracer.startNode('change_impact', {
      attempt: 1,
      summary: '基于上一版文件清单与增量变更意见生成结构化变更影响范围（change-impact.json）。',
      inputContext: {
        fromNode: ctx.designReview ? 'design_review' : 'planning',
        existingFileCount: existingPaths.length,
        regressionBaselineStatus: ctx.regressionBaseline?.status ?? 'not_provided',
      },
    });

    const messages = buildChangeImpactMessages(ctx);
    const res = await ctx.guardedLlm('engineering').chat({
      role: 'engineering',
      purpose: 'change_impact_analysis',
      jsonMode: true,
      maxOutputTokens: 2048,
      messages,
    });
    ctx.tracer.recordPrompt('change_impact', {
      role: 'engineering',
      purpose: 'change_impact_analysis',
      model: res.receipt?.model,
      messages,
      responsePreview: res.content,
      durationMs: res.receipt?.durationMs,
      inputTokens: res.receipt?.inputTokens,
      outputTokens: res.receipt?.outputTokens,
    });

    const parsed = extractJsonObject(res.content);
    const impact = normalizeChangeImpact(parsed, existingPaths);
    ctx.changeImpact = impact;
    attachChangeImpactToFeedback(ctx, impact);

    const impactJson = jsonPretty(impact);
    ctx.tracer.registerArtifact({
      nodeId: 'change_impact',
      name: 'change-impact.json',
      title: '增量变更影响范围清单',
      stageId: 'tasks',
      kind: 'json',
      content: impactJson,
    });
    ctx.tracer.finishNode('change_impact', {
      status: 'passed',
      summary: `变更影响分析完成：受影响文件 ${impact.affectedFiles.length} 个、新增文件 ${impact.newFiles.length} 个、豁免回归项 ${impact.updatedRegressionExpectations.length} 个。`,
      handoffToNext: buildHandoffContract({
        fromNode: 'change_impact',
        toNode: 'coding',
        summary: `约束增量修改范围至 ${impact.affectedFiles.join(', ')}，保持其余模块与锁定回归基线稳定。`,
        artifactHashes: { 'change-impact.json': digestText(impactJson) },
        keyDecisions: impact.affectedFiles,
        constraints: [impact.untouchedFilesNote],
      }),
    });
    await emitStageSnapshot(ctx, 'change_impact');
    return ctx;
  },
};
