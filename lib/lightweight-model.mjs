import { getModelConfig, snapshotModelControls } from './planner.mjs';
import { selectModelFetch } from './codex-provider.mjs';
import { guardModelContent, guardModelRequestContent } from './model-content-guard.mjs';
import { getModelRequestEvidence, runModelRequestWithEvidence } from './model-request-evidence.mjs';

const RESPONSE_BYTES = 512 * 1024;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const error = (code, message) => Object.assign(new Error(message), { code });

async function readResponse(response, state, signal) {
  if (!response.body) {
    state.responseComplete = true;
    return '';
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        state.responseComplete = true;
        return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      }
      bytes += value.byteLength;
      if (bytes > RESPONSE_BYTES) throw error('model_response_too_large', '模型响应超过 512 KiB。');
      chunks.push(value);
    }
  } finally {
    if (!state.responseComplete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createLightweightModel({ config, fetchImpl = fetch } = {}) {
  const settings = config ?? { ...getModelConfig(), apiKey: process.env.LLM_API_KEY?.trim() ?? '' };
  if ((!config && !settings.configured) || !settings.model || !settings.baseUrl) {
    throw error('model_configuration', '请配置 LLM_BASE_URL、LLM_MODEL 与服务所需的 LLM_API_KEY。');
  }
  const controls = snapshotModelControls(settings);
  const send = selectModelFetch(settings, fetchImpl);
  let url;
  try { url = new URL(`${settings.baseUrl.trim().replace(/\/+$/u, '')}/chat/completions`); }
  catch { throw error('model_configuration', '模型服务地址无效。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw error('model_configuration', '模型地址必须为 HTTP 或 HTTPS，且不含凭据、查询或片段。');
  }
  const apiKey = settings.apiKey ?? '';
  return async ({ prompt, data, maxOutputTokens, signal, reserve, settle }) => {
    const body = JSON.stringify({ model: settings.model, max_tokens: maxOutputTokens,
      ...(controls.jsonMode !== false ? { response_format: { type: 'json_object' } } : {}),
      ...(controls.thinking ? { thinking: { type: controls.thinking } } : {}),
      messages: [{ role: 'system', content: prompt }, { role: 'user', content: JSON.stringify(data) }] });
    const inputBytes = Buffer.byteLength(body);
    if (guardModelRequestContent(body, apiKey).credentialResponse) throw error('credential_input', '模型请求资料含配置凭据，已停止。');
    const id = await reserve({ inputBytes, maxOutputTokens, model: settings.model });
    let receipt;
    const request = runModelRequestWithEvidence(async state => {
      signal.throwIfAborted();
      state.dispatched = true;
      let response, raw;
      try {
        response = await send(url, { method: 'POST', redirect: 'error', signal, body,
          headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) } });
        raw = await readResponse(response, state, signal);
      } catch (cause) {
        signal.throwIfAborted();
        if (cause?.code === 'model_response_too_large') throw cause;
        throw error('model_transport', '模型请求或响应流中断，请核对服务和用量。');
      }
      if (!response.ok) throw error('model_http', `模型服务返回 HTTP ${response.status}。`);
      let envelope;
      try { envelope = JSON.parse(raw); }
      catch { throw error('invalid_model_response', '模型服务没有返回有效的 JSON 响应。'); }
      const choice = envelope?.choices?.[0];
      const finishReason = ['stop', 'length', 'content_filter', 'tool_calls'].includes(choice?.finish_reason) ? choice.finish_reason : 'unknown';
      receipt = { finishReason, inputTokens: count(envelope?.usage?.prompt_tokens), outputTokens: count(envelope?.usage?.completion_tokens) };
      if (receipt.outputTokens > maxOutputTokens) throw error('provider_budget_exceeded', '模型服务报告的输出超过了本次请求上限。');
      if (finishReason !== 'stop' || typeof choice?.message?.content !== 'string') {
        throw error(finishReason === 'length' ? 'model_output_limit' : 'invalid_model_response', '模型未返回完整的文本结果。');
      }
      const guarded = guardModelContent(choice.message.content, apiKey);
      if (guarded.credentialResponse) throw error('credential_response', '模型响应含配置凭据，已拒绝采用。');
      try {
        const content = guarded.content.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/iu, '$1');
        const value = JSON.parse(content);
        if (value && typeof value === 'object' && !Array.isArray(value)) return value;
      } catch { /* Route structurally unusable results back to the responsible role. */ }
      throw error('invalid_model_response', '模型结果缺少可读取的 JSON 对象。');
    }, { trackPromise: true });
    let value, failure;
    try { value = await request; }
    catch (cause) { failure = cause; }
    const transport = getModelRequestEvidence(request);
    const reconciliationRequired = transport.dispatched && !transport.responseComplete;
    try {
      await settle(id, { ...transport, finishReason: null, inputTokens: null, outputTokens: null, ...receipt,
        error: failure?.code ?? (failure ? 'model_interrupted' : null) });
    } catch (cause) { throw Object.assign(cause, { reconciliationRequired }); }
    if (failure) throw Object.assign(failure, { reconciliationRequired });
    return value;
  };
}
