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

function buildChatPayload({ model, maxOutputTokens, temperature, messages, tools, toolChoice, jsonMode, controls }) {
  const payload = {
    model,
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
  if (controls.reasoningEffort) {
    payload.reasoning_effort = controls.reasoningEffort;
  }
  return payload;
}

function parseToolArguments(argsText) {
  try {
    return { parsedArgs: argsText ? JSON.parse(argsText) : {}, parseError: null };
  } catch (cause) {
    return { parsedArgs: null, parseError: cause?.message ?? 'invalid json arguments' };
  }
}

function parseSingleToolCall(call, index, apiKey) {
  const fn = call?.function ?? {};
  const name = typeof fn.name === 'string' ? fn.name : '';
  const argsText = typeof fn.arguments === 'string'
    ? fn.arguments
    : JSON.stringify(fn.arguments ?? {});
  if (argsText && guardModelContent(argsText, apiKey).credentialResponse) {
    throw makeError('credential_response', '模型工具参数含配置凭据，已拒绝采用。');
  }
  const { parsedArgs, parseError } = parseToolArguments(argsText);
  return {
    id: typeof call?.id === 'string' && call.id ? call.id : `call_${index + 1}`,
    name,
    argumentsText: argsText,
    arguments: parsedArgs,
    parseError,
    ...(call?.extra_content ? { extraContent: call.extra_content } : {}),
  };
}

function parseJsonEnvelope(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    throw makeError('invalid_model_response', '模型服务未返回有效的 JSON 响应。');
  }
}

const VALID_FINISH_REASONS = new Set(['stop', 'length', 'content_filter', 'tool_calls']);

function extractMessageContent(message, apiKey) {
  const rawContent = typeof message.content === 'string' ? message.content : '';
  if (rawContent && guardModelContent(rawContent, apiKey).credentialResponse) {
    throw makeError('credential_response', '模型响应含配置凭据，已拒绝采用。');
  }
  return rawContent;
}

function parseChatEnvelope(raw, apiKey) {
  const envelope = parseJsonEnvelope(raw);
  const choice = envelope?.choices?.[0] ?? {};
  const finishReason = VALID_FINISH_REASONS.has(choice.finish_reason) ? choice.finish_reason : 'unknown';
  const usage = envelope?.usage ?? {};
  const message = choice.message ?? {};
  const rawContent = extractMessageContent(message, apiKey);
  const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const toolCalls = rawToolCalls.map((call, index) => parseSingleToolCall(call, index, apiKey));
  return {
    rawContent,
    toolCalls,
    finishReason,
    inputTokens: safeCount(usage.prompt_tokens),
    outputTokens: safeCount(usage.completion_tokens),
    ...(message.extra_content ? { extraContent: message.extra_content } : {}),
  };
}

function makeChatReceipt({ role, purpose, model, finishReason, inputTokens, outputTokens, startedAt, error = null }) {
  return {
    role,
    purpose,
    model,
    finishReason,
    inputTokens,
    outputTokens,
    usageKnown: inputTokens !== null && outputTokens !== null,
    durationMs: Date.now() - startedAt,
    error,
  };
}

const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);

function isTransientTransportError(cause, signal) {
  if (signal?.aborted || cause?.name === 'AbortError') return false;
  if (cause?.code === 'model_http' && RETRYABLE_HTTP_STATUSES.has(cause.httpStatus)) return true;
  if (cause instanceof TypeError && /fetch failed/iu.test(cause.message)) return true;
  return ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT']
    .includes(cause?.cause?.code ?? cause?.code);
}

function waitBackoff(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? makeError('aborted', '请求已取消。')); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(undefined); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? makeError('aborted', '请求已取消。')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function sendWithTransientRetry({ send, url, body, headers, signal, maxTransportRetries, retryDelayMs }) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await send(url, { method: 'POST', redirect: 'error', signal, body, headers });
      const raw = await readBoundedResponse(response, signal);
      if (!response.ok) {
        const err = Object.assign(makeError('model_http', `模型服务返回 HTTP ${response.status}。`), { httpStatus: response.status });
        throw err;
      }
      return raw;
    } catch (cause) {
      if (attempt >= maxTransportRetries || !isTransientTransportError(cause, signal)) {
        const subCode = cause?.cause?.code;
        if (subCode && cause instanceof Error && !cause.message.includes(subCode)) {
          cause.message = `${cause.message} (${subCode})`;
        }
        throw cause;
      }
      await waitBackoff(retryDelayMs * (2 ** attempt), signal);
    }
  }
}

/** @param {any} [options] */
export function createAgenticLlm({
  config,
  fetchImpl = fetch,
  onReceipt = (_receipt) => {},
  maxTransportRetries = 4,
  retryDelayMs = 2000,
} = {}) {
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
    specApiContractVersion: 1,
    /** @param {any} [options] */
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
      const body = JSON.stringify(buildChatPayload({
        model: settings.model,
        maxOutputTokens,
        temperature,
        messages,
        tools,
        toolChoice,
        jsonMode,
        controls,
      }));
      if (guardModelRequestContent(body, apiKey).credentialResponse) {
        throw makeError('credential_input', '模型请求包含配置凭据，已拒绝发送。');
      }

      let finishReason = null;
      let inputTokens = null;
      let outputTokens = null;

      try {
        const headers = { 'Content-Type': 'application/json' };
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        const raw = await sendWithTransientRetry({ send, url, body, headers, signal, maxTransportRetries, retryDelayMs });
        const parsed = parseChatEnvelope(raw, apiKey);
        ({ finishReason, inputTokens, outputTokens } = parsed);
        const receipt = makeChatReceipt({ role, purpose, model: settings.model, finishReason, inputTokens, outputTokens, startedAt });
        onReceipt(receipt);
        return {
          content: parsed.rawContent,
          toolCalls: parsed.toolCalls,
          ...(parsed.extraContent ? { extraContent: parsed.extraContent } : {}),
          finishReason,
          usage: { inputTokens, outputTokens, usageKnown: receipt.usageKnown },
          receipt,
        };
      } catch (cause) {
        const receipt = makeChatReceipt({ role, purpose, model: settings.model, finishReason, inputTokens, outputTokens, startedAt, error: cause?.code ?? 'model_error' });
        onReceipt(receipt);
        throw cause;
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
