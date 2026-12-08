import { getModelConfig, snapshotModelControls } from '../core/model-config.mjs';
import { selectModelFetch } from '../core/codex-provider.mjs';
import { guardModelContent, guardModelRequestContent } from '../core/model-content-guard.mjs';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const safeCount = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const makeError = (code, message) => Object.assign(new Error(message), { code });

async function readBoundedResponse(response, signal) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) {
        complete = true;
        return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      }
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw makeError('model_response_too_large', '模型响应超过 1 MiB 限制。');
      chunks.push(value);
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function resolveModelEndpoint(baseUrl) {
  let url;
  try {
    url = new URL(`${String(baseUrl ?? '').trim().replace(/\/+$/u, '')}/chat/completions`);
  } catch {
    throw makeError('model_configuration', '模型服务地址无效。');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw makeError('model_configuration', '模型地址必须为 HTTP 或 HTTPS，且不含凭据、查询或片段。');
  }
  return url;
}

export function createAgenticLlm({ config, fetchImpl = fetch, onReceipt = () => {} } = {}) {
  const settings = config ?? { ...getModelConfig(), apiKey: process.env.LLM_API_KEY?.trim() ?? '' };
  if ((!config && !settings.configured) || !settings.model || !settings.baseUrl) {
    throw makeError('model_configuration', '请配置 LLM_BASE_URL、LLM_MODEL 与服务所需的 LLM_API_KEY。');
  }
  const controls = snapshotModelControls(settings);
  const send = selectModelFetch(settings, fetchImpl);
  const url = resolveModelEndpoint(settings.baseUrl);
  const apiKey = settings.apiKey ?? '';

  return {
    model: settings.model,
    baseUrl: settings.baseUrl,
    async chat({
      messages,
      tools,
      toolChoice,
      jsonMode = false,
      maxOutputTokens = 8192,
      temperature = 0.2,
      signal,
      role = 'agent',
      purpose = 'chat',
    } = {}) {
      signal?.throwIfAborted();
      const startedAt = Date.now();
      const payload = {
        model: settings.model,
        max_tokens: maxOutputTokens,
        temperature,
        messages,
      };
      if (Array.isArray(tools) && tools.length) {
        payload.tools = tools;
        payload.tool_choice = toolChoice ?? 'auto';
      } else if (jsonMode && controls.jsonMode !== false) {
        payload.response_format = { type: 'json_object' };
      }
      if (controls.thinking) {
        payload.thinking = { type: controls.thinking };
      }
      const body = JSON.stringify(payload);
      if (guardModelRequestContent(body, apiKey).credentialResponse) {
        throw makeError('credential_input', '模型请求包含配置凭据，已拒绝发送。');
      }

      let raw = '';
      let response;
      let finishReason = null;
      let inputTokens = null;
      let outputTokens = null;
      let failure = null;

      try {
        response = await send(url, {
          method: 'POST',
          redirect: 'error',
          signal,
          body,
          headers: {
            'Content-Type': 'application/json',
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          },
        });
        raw = await readBoundedResponse(response, signal);
        if (!response.ok) {
          throw makeError('model_http', `模型服务返回 HTTP ${response.status}。`);
        }
        let envelope;
        try {
          envelope = JSON.parse(raw);
        } catch {
          throw makeError('invalid_model_response', '模型服务未返回有效的 JSON 响应。');
        }
        const choice = envelope?.choices?.[0];
        finishReason = ['stop', 'length', 'content_filter', 'tool_calls'].includes(choice?.finish_reason)
          ? choice.finish_reason
          : 'unknown';
        inputTokens = safeCount(envelope?.usage?.prompt_tokens);
        outputTokens = safeCount(envelope?.usage?.completion_tokens);

        const message = choice?.message ?? {};
        const rawContent = typeof message.content === 'string' ? message.content : '';
        if (rawContent) {
          const guarded = guardModelContent(rawContent, apiKey);
          if (guarded.credentialResponse) throw makeError('credential_response', '模型响应含配置凭据，已拒绝采用。');
        }
        const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
        const toolCalls = rawToolCalls.map((call, index) => {
          const name = typeof call?.function?.name === 'string' ? call.function.name : '';
          const argsText = typeof call?.function?.arguments === 'string'
            ? call.function.arguments
            : JSON.stringify(call?.function?.arguments ?? {});
          if (argsText) {
            const guarded = guardModelContent(argsText, apiKey);
            if (guarded.credentialResponse) throw makeError('credential_response', '模型工具参数含配置凭据，已拒绝采用。');
          }
          let parsedArgs = null;
          let parseError = null;
          try {
            parsedArgs = argsText ? JSON.parse(argsText) : {};
          } catch (cause) {
            parseError = cause?.message ?? 'invalid json arguments';
          }
          return {
            id: typeof call?.id === 'string' && call.id ? call.id : `call_${index + 1}`,
            name,
            argumentsText: argsText,
            arguments: parsedArgs,
            parseError,
          };
        });

        const receipt = {
          role,
          purpose,
          model: settings.model,
          finishReason,
          inputTokens,
          outputTokens,
          usageKnown: inputTokens !== null && outputTokens !== null,
          durationMs: Date.now() - startedAt,
          error: null,
        };
        onReceipt(receipt);
        return {
          content: rawContent,
          toolCalls,
          finishReason,
          usage: {
            inputTokens,
            outputTokens,
            usageKnown: receipt.usageKnown,
          },
          receipt,
        };
      } catch (cause) {
        failure = cause;
        const receipt = {
          role,
          purpose,
          model: settings.model,
          finishReason,
          inputTokens,
          outputTokens,
          usageKnown: inputTokens !== null && outputTokens !== null,
          durationMs: Date.now() - startedAt,
          error: cause?.code ?? 'model_error',
        };
        onReceipt(receipt);
        throw failure;
      }
    },
  };
}

export function extractJsonObject(text) {
  if (typeof text !== 'string') throw makeError('invalid_model_response', '模型未返回 JSON 文本。');
  const trimmed = text.trim();
  const fenced = trimmed.replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/iu, '$1').trim();
  for (const candidate of [fenced, trimmed]) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* try next */ }
  }
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      const parsed = JSON.parse(trimmed.slice(first, last + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* fall through */ }
  }
  throw makeError('invalid_model_response', '模型返回内容不是有效的 JSON 对象。');
}

export function summarizeReceipts(receipts = []) {
  let inputTokens = 0;
  let outputTokens = 0;
  let unknownUsageCalls = 0;
  let totalDurationMs = 0;
  const byRole = {};
  for (const item of receipts) {
    if (!item || typeof item !== 'object') continue;
    const role = item.role || 'unknown';
    byRole[role] ??= { calls: 0, inputTokens: 0, outputTokens: 0, unknownUsageCalls: 0, durationMs: 0 };
    byRole[role].calls += 1;
    byRole[role].durationMs += Number.isFinite(item.durationMs) ? item.durationMs : 0;
    totalDurationMs += Number.isFinite(item.durationMs) ? item.durationMs : 0;
    if (Number.isSafeInteger(item.inputTokens) && Number.isSafeInteger(item.outputTokens)) {
      inputTokens += item.inputTokens;
      outputTokens += item.outputTokens;
      byRole[role].inputTokens += item.inputTokens;
      byRole[role].outputTokens += item.outputTokens;
    } else {
      unknownUsageCalls += 1;
      byRole[role].unknownUsageCalls += 1;
    }
  }
  return {
    calls: receipts.length,
    inputTokens: unknownUsageCalls === receipts.length && receipts.length > 0 ? null : inputTokens,
    outputTokens: unknownUsageCalls === receipts.length && receipts.length > 0 ? null : outputTokens,
    unknownUsageCalls,
    totalDurationMs,
    byRole,
  };
}
