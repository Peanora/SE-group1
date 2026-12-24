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

export async function requestSpecPrdRepair({ llm, signal, tracer, onReceipt, missingPrdItems, previousContent, ...input }) {
  const baseline = buildSpecMessages(input);
  const limit = designOutputLimit();
  const missingList = missingPrdItems.map(p => `${p.id}（${p.title || p.requirement || p.id}）`).join('、');
  const messages = [
    ...baseline,
    { role: 'assistant', content: String(previousContent || '').slice(0, 24_000) },
    {
      role: 'user',
      content: [
        `The generated Design Specification left approved PRD inScope item(s) unmapped: ${missingList}.`,
        'Return the complete JSON specification preserving all existing requirements, interfaces, NFRs and constraints, and ensure EVERY approved PRD item listed above is explicitly linked via `prdId` on a `REQ-xxx` entry in `requirements` (with testable description and sourceQuote).',
        'Return ONLY the complete JSON object.',
      ].join('\n'),
    },
  ];
  signal?.throwIfAborted();
  const role = 'spec';
  const purpose = 'design_spec_prd_repair';
  const response = await llm.chat({
    signal, role, purpose, messages, jsonMode: true, useConfiguredReasoning: true, maxOutputTokens: limit,
  });
  if (response.receipt) onReceipt?.(response.receipt);
  const { model, durationMs, inputTokens, outputTokens } = response.receipt ?? {};
  tracer?.recordPrompt('spec', { role, purpose, messages, model, durationMs, inputTokens, outputTokens, responsePreview: response.content });
  signal?.throwIfAborted();
  if ((response.finishReason ?? response.receipt?.finishReason) === 'length') {
    throw new Error(`设计规格补齐 PRD 映射时输出被截断（请求上限 ${limit} tokens）。`);
  }
  return response;
}
