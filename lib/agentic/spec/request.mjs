import { buildSpecMessages } from '../prompts/spec.mjs';

function designOutputLimit() {
  const value = process.env.LLM_MAX_TOKENS?.trim();
  if (!value) return 16_384;
  if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('LLM_MAX_TOKENS 必须是正整数，请检查工作台环境配置。');
  }
  return Number(value);
}

// Both project types request the same full specification. Never accept a
// length stop, even when the prefix happens to be syntactically valid JSON.
export async function requestDesignSpec({ llm, signal, tracer, onReceipt, ...input }) {
  const baseline = input.patch ? [
    {role:'system',content:'Return only {"additions":[{"clauseId":"...","title":"...","description":"..."}]}. Add one requirement per missing clause. Preserve exact numeric anchors. Never rewrite existing requirements.'},
    {role:'user',content:JSON.stringify(input.patch)},
  ] : buildSpecMessages(input);
  if (input.coverageFeedback) baseline.push({ role: 'user', content: input.coverageFeedback });
  const limit = designOutputLimit();
  const initial = Math.min(input.taskDifficulty?.difficulty === 'simple' ? 4096 : 8192, limit);
  const send = async (purpose, messages, maxOutputTokens) => {
    signal?.throwIfAborted();
    const role = 'spec';
    const response = await llm.chat({
      signal, role, purpose, messages, jsonMode: true, useConfiguredReasoning: true, maxOutputTokens,
    });
    if (response.receipt) onReceipt?.(response.receipt);
    const { model, durationMs, inputTokens, outputTokens } = response.receipt ?? {};
    tracer?.recordPrompt('spec', { role, purpose, messages, model, durationMs, inputTokens, outputTokens, responsePreview: response.content });
    signal?.throwIfAborted();
    return response;
  };
  const truncated = response => (response.finishReason ?? response.receipt?.finishReason) === 'length';
  const first = await send(input.patch?'design_spec_patch':'design_spec', baseline, initial);
  if (!truncated(first)) return first;
  if (input.patch) throw Error('规格补丁被截断');

  tracer?.log('spec', 'warn', 'spec_truncated',
    `设计规格输出被截断（请求上限 ${initial} tokens）。保留原需求和已确认的基线，重新生成精简完整的规格（上限 ${limit} tokens）。`);
  const recovered = await send('design_spec_recover', [...baseline, {
    role: 'user',
    content: 'The previous response was truncated. Generate the complete JSON object from scratch. Use concise clauses and no repeated prose. Keep every requirement, PRD link, interface, constraint and acceptance condition.',
  }], limit);
  if (truncated(recovered)) {
    throw new Error(`设计规格重新生成后仍被截断（finish_reason=length，请求上限 ${limit} tokens）。请检查模型服务的输出限制或 LLM_MAX_TOKENS，再从设计规格重试。`);
  }
  return recovered;
}

function compactExistingSpecSummary(spec) {
  return {
    title: spec?.title || '',
    requirements: (spec?.requirements ?? []).map(r => ({
      id: r.id,
      ...(r.prdId ? { prdId: r.prdId } : {}),
      title: r.title,
    })),
    nonFunctionalRequirements: (spec?.nonFunctionalRequirements ?? []).map(n => ({ id: n.id, requirement: n.requirement })),
    apiRoutes: (spec?.apiRoutes ?? []).slice(0, 40),
    dataModel: (spec?.dataModel ?? []).slice(0, 24),
  };
}

export async function requestSpecPrdRepair({ llm, signal, tracer, onReceipt, missingPrdItems, previousSpec = null, previousContent = '' }) {
  const missingPayload = missingPrdItems.map(p => ({
    id: p.id,
    title: p.title || p.id,
    requirement: p.requirement || p.title || '',
    sourceBasis: p.sourceBasis || '',
  }));
  const existingSummary = previousSpec
    ? compactExistingSpecSummary(previousSpec)
    : { previousExcerpt: String(previousContent || '').slice(0, 6000) };
  const messages = [
    {
      role: 'system',
      content: [
        'Return ONLY a compact JSON patch object for missing approved PRD links — do NOT rewrite existing requirements.',
        'Schema: { "prdLinks": [{ "reqId": "REQ-001", "prdId": "PRD-009" }], "additions": [{ "id"?: "REQ-010", "prdId": "PRD-009", "title": string, "description": string, "sourceQuote": string }], "nonFunctionalRequirements"?: [{ "id"?: "NFR-001", "category": string, "requirement": string, "metric": string, "testableClause": string }], "apiRoutes"?: string[], "dataModel"?: string[], "edgeCases"?: string[] }.',
        'For each missing PRD item, either map it to an existing REQ via `prdLinks` OR add one cohesive entry in `additions` with `prdId`, testable `description`, and exact `sourceQuote`.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify({ existingSpec: existingSummary, missingPrdItems: missingPayload }),
    },
  ];
  signal?.throwIfAborted();
  const role = 'spec';
  const purpose = 'design_spec_prd_repair';
  const response = await llm.chat({
    signal, role, purpose, messages, jsonMode: true, useConfiguredReasoning: true, maxOutputTokens: 4096,
  });
  if (response.receipt) onReceipt?.(response.receipt);
  const { model, durationMs, inputTokens, outputTokens } = response.receipt ?? {};
  tracer?.recordPrompt('spec', { role, purpose, messages, model, durationMs, inputTokens, outputTokens, responsePreview: response.content });
  signal?.throwIfAborted();
  if ((response.finishReason ?? response.receipt?.finishReason) === 'length') {
    throw new Error('设计规格补齐 PRD 映射时输出被截断（请求上限 4096 tokens）。');
  }
  return response;
}

export async function requestSpecCoveragePatch({ llm, signal, tracer, onReceipt, existingSpec, coverageFeedback, isOutline = false }) {
  const existingSummary = compactExistingSpecSummary(existingSpec);
  const messages = [
    {
      role: 'system',
      content: [
        'Return ONLY a compact JSON patch adding the uncovered source clauses — never rewrite already covered requirements.',
        isOutline
          ? 'Schema: { "additions": [{ "id"?: "REQ-020", "prdId"?: "PRD-001", "title": string, "description": string, "sourceQuote": string, "outcome"?: string }], "nonFunctionalRequirements"?: [{ "id"?: "NFR-010", "category": string, "requirement": string, "metric": string, "testableClause": string }], "apiIndex"?: [{ "method": string, "path": string, "owner": string, "intent": string }], "apiRoutes"?: string[], "dataModel"?: string[], "sharedRules"?: string[], "edgeCases"?: string[] }.'
          : 'Schema: { "additions": [{ "id"?: "REQ-020", "prdId"?: "PRD-001", "title": string, "description": string, "sourceQuote": string }], "nonFunctionalRequirements"?: [{ "id"?: "NFR-010", "category": string, "requirement": string, "metric": string, "testableClause": string }], "apiRoutes"?: string[], "dataModel"?: string[], "edgeCases"?: string[] }.',
        'Preserve exact numeric limits, roles, prohibitions, and units verbatim. Put handoff/reporting instructions only in summary if needed, never as app REQs.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `${JSON.stringify({ existingSpec: existingSummary })}\n${coverageFeedback}`,
    },
  ];
  signal?.throwIfAborted();
  const role = 'spec';
  const purpose = 'design_spec_coverage_patch';
  const response = await llm.chat({
    signal, role, purpose, messages, jsonMode: true, useConfiguredReasoning: true, maxOutputTokens: 4096,
  });
  if (response.receipt) onReceipt?.(response.receipt);
  const { model, durationMs, inputTokens, outputTokens } = response.receipt ?? {};
  tracer?.recordPrompt('spec', { role, purpose, messages, model, durationMs, inputTokens, outputTokens, responsePreview: response.content });
  signal?.throwIfAborted();
  if ((response.finishReason ?? response.receipt?.finishReason) === 'length') {
    throw new Error('设计规格增量补齐未覆盖条款时输出被截断（请求上限 4096 tokens）。');
  }
  return response;
}
