import { setTimeout as delay } from 'node:timers/promises';
import { ManagedReplyError } from '../core/managed-reply.mjs';
import { getModelConfig, snapshotModelControls } from '../core/model-config.mjs';
import { CODEX_MODEL_ENDPOINT, selectModelFetch } from '../core/codex-provider.mjs';
import { guardModelContent, guardModelRequestContent } from '../core/model-content-guard.mjs';
import { carryContinuation, nativeToolsEnvelope, nativeToolsPayload, useNativeTools } from './openai-tools.mjs';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const isLocalModel = config => Boolean(config.cliFetch || config.codexExecutable || config.baseUrl === CODEX_MODEL_ENDPOINT);
export const modelTimeoutMs = config => isLocalModel(config) ? 60 * 60 * 1000 : 180_000;
const safeCount = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const makeError = (code, message) => Object.assign(new Error(message), { code });

async function readBoundedResponse(response, signal) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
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
    signal?.removeEventListener('abort', onAbort);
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

function resolveChatControls(controls, { openAi, model, useConfiguredReasoning, callEffort, defaultEffort }) {
  const apply = Boolean(callEffort) || configuredEffort(openAi, model, useConfiguredReasoning);
  return apply ? withReasoningEffort(controls, callEffort ?? defaultEffort) : controls;
}

function withReasoningEffort(controls, setting) {
  if (setting == null || setting === '') return controls;
  const effort = typeof setting === 'string' ? setting.trim() : null;
  if (!['none', 'minimal', 'low', 'medium', 'high'].includes(effort)) {
    throw makeError('model_configuration', 'LLM_REASONING_EFFORT 配置无效。');
  }
  return { ...controls, reasoningEffort: effort };
}

export function buildAssistantMessage(response) {
  return {
    role: 'assistant',
    ...carryContinuation(response),
    content: response.content || null,
    ...(response.extraContent != null ? { extra_content: response.extraContent } : {}),
    ...(response.toolCalls.length
      ? {
        tool_calls: response.toolCalls.map(call => ({
          id: call.id,
          type: 'function',
          ...(call.extraContent != null ? { extra_content: call.extraContent } : {}),
          function: { name: call.name, arguments: call.argumentsText || '{}' },
        })),
      }
      : {}),
  };
}

function buildChatPayload({ model, maxOutputTokens, temperature, messages, tools, toolChoice, jsonMode, controls, openAi }) {
  const reasoningModel = openAi && /^(?:gpt-5(?:[.-]|$)|o[134](?:-|$))/u.test(model);
  /** @type {Record<string, unknown>} */
  const payload = {
    model,
    ...(openAi ? { max_completion_tokens: maxOutputTokens, store: false } : { max_tokens: maxOutputTokens }),
    ...(!reasoningModel ? { temperature } : {}),
    messages,
  };
  if (Array.isArray(tools) && tools.length) {
    payload.tools = tools;
    payload.tool_choice = toolChoice ?? 'auto';
  } else if (jsonMode && controls.jsonMode !== false) {
    payload.response_format = { type: 'json_object' };
  }
  if (controls.thinking && !openAi) {
    payload.thinking = { type: controls.thinking };
  }
  if (controls.reasoningEffort) payload.reasoning_effort = controls.reasoningEffort;
  return payload;
}

function parseToolArguments(argsText) {
  try {
    return { parsedArgs: argsText ? JSON.parse(argsText) : {}, parseError: null };
  } catch (cause) {
    return { parsedArgs: null, parseError: cause?.message ?? 'invalid json arguments' };
  }
}

// Preserve provider metadata on its original message or tool call. It is
// opaque conversation state, never a tool argument or a usage receipt.
function parseExtraContent(value, apiKey) {
  if (value == null) return {};
  if (guardModelContent(JSON.stringify(value), apiKey).credentialResponse) {
    throw makeError('credential_response', '模型附加信息含配置凭据，已拒绝采用。');
  }
  return { extraContent: value };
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
    ...parseExtraContent(call?.extra_content, apiKey),
  };
}

function decodeEnvelope(raw, nativeTools) {
  let envelope;
  try {
    envelope = JSON.parse(raw);
  } catch {
    throw makeError('invalid_model_response', '模型服务未返回有效的 JSON 响应。');
  }
  return nativeTools ? nativeToolsEnvelope(envelope) : envelope;
}

function extractUsageCounts(usage) {
  const inputTokens = safeCount(usage?.prompt_tokens);
  const outputTokens = safeCount(usage?.completion_tokens);
  const rawCached = usage?.prompt_tokens_details?.cached_tokens
    ?? usage?.input_tokens_details?.cached_tokens
    ?? usage?.cache_read_input_tokens;
  return { inputTokens, outputTokens, cachedInputTokens: safeCount(rawCached) };
}

function parseChatEnvelope(raw, apiKey, nativeTools) {
  const envelope = decodeEnvelope(raw, nativeTools);
  const choice = envelope?.choices?.[0];
  const rawFinish = choice?.finish_reason;
  const finishReason = ['stop', 'length', 'content_filter', 'tool_calls'].includes(rawFinish) ? rawFinish : 'unknown';
  const { inputTokens, outputTokens, cachedInputTokens } = extractUsageCounts(envelope?.usage);
  const message = choice?.message ?? {};
  const rawContent = typeof message.content === 'string' ? message.content : '';
  if (rawContent && guardModelContent(rawContent, apiKey).credentialResponse) {
    throw makeError('credential_response', '模型响应含配置凭据，已拒绝采用。');
  }
  const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const toolCalls = rawToolCalls.map((call, index) => parseSingleToolCall(call, index, apiKey));
  const response = { content: rawContent, toolCalls, ...carryContinuation(message), ...parseExtraContent(message.extra_content, apiKey) };
  return { response, finishReason, inputTokens, outputTokens, cachedInputTokens };
}

function makeChatReceipt({
  role, purpose, model, finishReason, inputTokens, outputTokens, cachedInputTokens = null,
  startedAt, error = null, transportAttempts = 1,
}) {
  return {
    role,
    purpose,
    model,
    finishReason,
    inputTokens,
    outputTokens,
    ...(cachedInputTokens !== null ? { cachedInputTokens } : {}),
    usageKnown: inputTokens !== null && outputTokens !== null,
    durationMs: Date.now() - startedAt,
    transportAttempts,
    error,
  };
}

function modelHttpError(response, raw) {
  const error = makeError('model_http', '模型服务返回 HTTP ' + response.status + '。');
  try {
    const field = JSON.parse(raw)?.error?.param;
    if (['model', 'tools', 'tool_choice', 'reasoning_effort', 'max_tokens', 'max_completion_tokens', 'temperature', 'response_format', 'messages', 'input', 'reasoning.effort', 'max_output_tokens'].includes(field)) {
      error.message += ' 请检查参数 ' + field + '。';
    }
  } catch { /* Do not expose untrusted provider responses or credential echoes. */ }
  return Object.assign(error, { httpStatus: response.status, retryAfter: response.headers.get('retry-after') });
}

function configuredEffort(openAi, model, requested) {
  if (requested === false) return false;
  return requested === true || (openAi && /^gpt-5/u.test(model)) || /^gemini-(?:2\.5|3)/iu.test(String(model || ''));
}

function attachReceipt(cause, receipt) {
  if (cause instanceof Error && Object.isExtensible(cause)) Object.assign(cause, { receipt });
}

function modelRequest(url, chat, enabled) {
  if (url.origin !== 'https://api.openai.com' || url.pathname !== '/v1/chat/completions') {
    return { endpoint: url, body: JSON.stringify(chat), nativeTools: false };
  }
  if (useNativeTools(chat, enabled)) {
    return { endpoint: new URL('/v1/responses', url), body: JSON.stringify(nativeToolsPayload(chat)), nativeTools: true };
  }
  if (chat.tools && /^gpt-5\.4(?:-|$)/u.test(chat.model)) chat.reasoning_effort = 'none';
  return { endpoint: url, body: JSON.stringify(chat), nativeTools: false };
}

const TRANSIENT_TRANSPORT_CODES = new Set([
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED', 'EAI_AGAIN',
]);

function isTransientTransportError(err, signal, timedOut = false) {
  if (signal?.aborted || err?.httpStatus) return false;
  if (timedOut) return true;
  if (TRANSIENT_TRANSPORT_CODES.has(err?.cause?.code) || TRANSIENT_TRANSPORT_CODES.has(err?.code)) return true;
  return err instanceof TypeError && err.message === 'fetch failed';
}

function createAttemptSignal(signal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = timeoutMs > 0 ? setTimeout(() => {
    timedOut = true;
    controller.abort(makeError('model_timeout', `模型请求超过 ${timeoutMs}ms 未响应。`));
  }, timeoutMs) : null;
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup() {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

const RETRYABLE_HTTP_STATUS = new Set([429, 502, 503, 504]);
const MAX_RETRY_AFTER_MS = 30_000;
const RATE_LIMIT_BACKOFF_MS = [2000, 6000, 12_000, 20_000];
const DEFAULT_BACKOFF_MS = [700, 1800, 4500];

function isQuotaExhausted429(raw) {
  try {
    const err = JSON.parse(raw)?.error;
    const code = String(err?.code || err?.type || '').toLowerCase();
    const msg = String(err?.message || '').toLowerCase();
    return code.includes('insufficient_quota') || msg.includes('exceeded your current quota');
  } catch {
    return false;
  }
}

function parseRetryAfterMs(headerVal, fallbackMs) {
  if (!headerVal) return fallbackMs;
  const secs = Number(headerVal);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(MAX_RETRY_AFTER_MS, Math.max(200, Math.ceil(secs * 1000)));
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) return Math.min(MAX_RETRY_AFTER_MS, Math.max(200, dateMs - Date.now()));
  return fallbackMs;
}

function resolveRetryableHttpWaitMs(response, raw, attempt) {
  if (!RETRYABLE_HTTP_STATUS.has(response.status)) return 0;
  if (response.status === 429 && isQuotaExhausted429(raw)) return 0;
  const schedule = response.status === 429 ? RATE_LIMIT_BACKOFF_MS : DEFAULT_BACKOFF_MS;
  if (attempt >= schedule.length) return 0;
  return parseRetryAfterMs(response.headers?.get?.('retry-after'), schedule[attempt]);
}

function finalizeTransportError(err, timedOut, timeoutMs, attempt) {
  const finalErr = timedOut && err?.code !== 'model_timeout'
    ? makeError('model_timeout', `模型请求超过 ${timeoutMs}ms 未响应。`)
    : err;
  if (finalErr && typeof finalErr === 'object') {
    finalErr.transportRetriesHandled = true;
    finalErr.transportAttempts = attempt + 1;
  }
  return finalErr;
}

async function fetchAndReadWithRetry(send, endpoint, init, signal, timeoutMs, localProcess, retry) {
  for (let attempt = 0; ; attempt += 1) {
    const attemptSignal = createAttemptSignal(signal, timeoutMs);
    let waitMs = 0;
    try {
      const response = await send(endpoint, { ...init, signal: attemptSignal.signal });
      const raw = await readBoundedResponse(response, attemptSignal.signal);
      waitMs = retry ? resolveRetryableHttpWaitMs(response, raw, attempt) : 0;
      if (!waitMs) return { response, raw, transportAttempts: attempt + 1 };
    } catch (err) {
      const timedOut = attemptSignal.didTimeout();
      if (!retry || localProcess || attempt >= DEFAULT_BACKOFF_MS.length || !isTransientTransportError(err, signal, timedOut)) {
        throw finalizeTransportError(err, timedOut, timeoutMs, attempt);
      }
      waitMs = DEFAULT_BACKOFF_MS[attempt];
    } finally {
      attemptSignal.cleanup();
    }
    await delay(waitMs, undefined, { signal });
  }
}

function buildRequestHeaders(apiKey) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

function finalizeFailedChat(cause, meta) {
  if (cause && typeof cause === 'object') cause.transportRetriesHandled = true;
  if (cause instanceof ManagedReplyError && cause.cliUsage)
    Object.assign(meta, extractUsageCounts(cause.cliUsage), { finishReason: 'rejected' });
  const attempts = Number(cause?.transportAttempts) || meta.transportAttempts;
  const receipt = makeChatReceipt({
    role: meta.role,
    purpose: meta.purpose,
    model: meta.model,
    finishReason: meta.finishReason,
    inputTokens: meta.inputTokens,
    outputTokens: meta.outputTokens,
    cachedInputTokens: meta.cachedInputTokens,
    startedAt: meta.startedAt,
    transportAttempts: attempts,
    error: cause?.code ?? 'model_error',
  });
  meta.onReceipt(receipt);
  attachReceipt(cause, receipt);
  throw cause;
}

function modelTransport(settings, fetchImpl, requestTimeoutMs) {
  const localProcess = isLocalModel(settings);
  const timeoutMs = requestTimeoutMs ?? modelTimeoutMs(settings);
  const send = settings.cliFetch ?? selectModelFetch(settings, fetchImpl);
  return { send, localProcess, timeoutMs, localTimeoutMs: localProcess ? timeoutMs : null };
}

/** @param {any} [options] */
export function createAgenticLlm({
  config,
  fetchImpl = fetch,
  onReceipt = (_receipt) => {},
  requestTimeoutMs,
} = {}) {
  const settings = config ?? { ...getModelConfig(), apiKey: process.env.LLM_API_KEY?.trim() ?? '' };
  if ((!config && !settings.configured) || !settings.model || !settings.baseUrl) {
    throw makeError('model_configuration', '请配置 LLM_BASE_URL、LLM_MODEL 与服务所需的 LLM_API_KEY。');
  }
  const controls = snapshotModelControls(settings);
  const effort = Object.getOwnPropertyDescriptor(settings, 'reasoningEffort')?.value ?? process.env.LLM_REASONING_EFFORT;
  const { send, localProcess, timeoutMs, localTimeoutMs } = modelTransport(settings, fetchImpl, requestTimeoutMs);
  const url = resolveModelEndpoint(settings.baseUrl);
  const openAi = url.origin === 'https://api.openai.com';
  const apiKey = settings.apiKey ?? '';

  return {
    model: settings.model,
    baseUrl: settings.baseUrl,
    localTimeoutMs,
    reasoningEffort: effort,
    /** @param {any} [options] */
    async chat({
      messages,
      useConfiguredReasoning,
      reasoningEffort: callEffort,
      tools,
      toolChoice,
      jsonMode = false,
      maxOutputTokens = 8192,
      transportRetry = true,
      temperature = 0.2,
      signal,
      role = 'agent',
      purpose = 'chat',
    } = {}) {
      signal?.throwIfAborted();
      const startedAt = Date.now();
      const effectiveControls = resolveChatControls(controls, {
        openAi, model: settings.model, useConfiguredReasoning, callEffort, defaultEffort: effort,
      });
      const { endpoint, body, nativeTools } = modelRequest(url, buildChatPayload({
        model: settings.model, openAi, maxOutputTokens, temperature, messages, tools, toolChoice, jsonMode, controls: effectiveControls,
      }), useConfiguredReasoning);
      if (guardModelRequestContent(body, apiKey).credentialResponse) {
        throw makeError('credential_input', '模型请求包含配置凭据，已拒绝发送。');
      }

      const meta = {
        role, purpose, model: settings.model, finishReason: null,
        inputTokens: null, outputTokens: null, cachedInputTokens: null, startedAt, transportAttempts: 1, onReceipt,
      };
      try {
        const fetched = await fetchAndReadWithRetry(
          send, endpoint, { method: 'POST', redirect: 'error', body, headers: buildRequestHeaders(apiKey) }, signal, timeoutMs, localProcess, transportRetry,
        );
        meta.transportAttempts = fetched.transportAttempts;
        if (!fetched.response.ok) throw modelHttpError(fetched.response, fetched.raw);
        const parsed = parseChatEnvelope(fetched.raw, apiKey, nativeTools);
        meta.finishReason = parsed.finishReason;
        meta.inputTokens = parsed.inputTokens;
        meta.outputTokens = parsed.outputTokens;
        meta.cachedInputTokens = parsed.cachedInputTokens;
        const receipt = makeChatReceipt(meta);
        onReceipt(receipt);
        return {
          ...parsed.response,
          finishReason: parsed.finishReason,
          usage: {
            inputTokens: parsed.inputTokens,
            outputTokens: parsed.outputTokens,
            ...(parsed.cachedInputTokens !== null ? { cachedInputTokens: parsed.cachedInputTokens } : {}),
            usageKnown: receipt.usageKnown,
          },
          receipt,
        };
      } catch (cause) {
        finalizeFailedChat(cause, meta);
      }
    },
  };
}

function escapeControlChar(ch) {
  if (ch === '\n') return '\\n';
  if (ch === '\r') return '\\r';
  if (ch === '\t') return '\\t';
  return '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0');
}

/** Escape unescaped ASCII control characters (0x00–0x1F) only inside JSON string literals. */
export function escapeControlCharsInJsonStrings(text) {
  const src = String(text ?? '');
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
    } else if (escaped) {
      escaped = false;
      out += ch;
    } else if (ch === '\\') {
      escaped = true;
      out += ch;
    } else if (ch === '"') {
      inString = false;
      out += ch;
    } else if (ch.charCodeAt(0) < 0x20) {
      out += escapeControlChar(ch);
    } else {
      out += ch;
    }
  }
  return out;
}

function tryParseJsonObject(raw) {
  for (const text of [raw, escapeControlCharsInJsonStrings(raw)]) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* try sanitized fallback */ }
  }
  return null;
}

function balancedJsonObjects(src) {
  const out = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') { if (depth === 0) start = i; depth += 1; }
    else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) { out.push(src.slice(start, i + 1)); start = -1; }
    }
  }
  return out.sort((a, b) => b.length - a.length);
}

export function extractJsonObject(text) {
  if (typeof text !== 'string') throw makeError('invalid_model_response', '模型未返回 JSON 文本。');
  const trimmed = text.trim();
  const fenced = trimmed.replace(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n?```$/iu, '$1').trim();
  const embedded = [...trimmed.matchAll(/```(?:json)?\s*\r?\n([\s\S]*?)```/giu)].map(m => m[1].trim());
  for (const candidate of [fenced, ...embedded, trimmed, ...balancedJsonObjects(trimmed)]) {
    const parsed = tryParseJsonObject(candidate);
    if (parsed) return parsed;
  }
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) {
    const parsed = tryParseJsonObject(trimmed.slice(first, last + 1));
    if (parsed) return parsed;
  }
  throw makeError('invalid_model_response', '模型返回内容不是有效的 JSON 对象。');
}

const stageLabels = {
  meeting: '需求会议', spec: '设计规格', planning: '任务拆解', design_review: '设计评审',
  coding: '开发自测', api_test: '接口测试', e2e_test: '浏览器验收', review: '独立审查', other: '其他',
};

function receiptStage({ purpose = '', role, nodeId }) {
  if (nodeId && Object.hasOwn(stageLabels, nodeId)) return nodeId;
  if (/^meeting_/u.test(purpose)) return 'meeting';
  if (/^design_review_/u.test(purpose)) return 'design_review';
  if (/^playwright_/u.test(purpose)) return 'e2e_test';
  if (/^(coding|brownfield)_/u.test(purpose)) return 'coding';
  if (/^wideband_delphi/u.test(purpose)) return 'planning';
  const roles = { spec: 'spec', engineering: 'planning', coding: 'coding', verification: 'api_test', review: 'review' };
  return Object.hasOwn(roles, role) ? roles[role] : 'other';
}

function addSteps(row,item) {
  if (Number.isSafeInteger(item.peakContextTokens) && item.peakContextTokens>0)
    row.peakContextTokens=Math.max(row.peakContextTokens || 0,item.peakContextTokens);
  if (Number.isSafeInteger(item.modelRequests) && item.modelRequests>0)
    row.modelRequests=(row.modelRequests || 0)+item.modelRequests;
  if (item.modelRequests>0) row.measuredTurns=(row.measuredTurns || 0)+1;
}

function addReceipt(row, item) {
  row.calls++;
  addSteps(row,item);
  if (item.executor === 'native') {
    row.nativeTurns = (row.nativeTurns || 0) + 1;
    row.commands = (row.commands || 0) + (item.commands || 0);
    row.failedCommands = (row.failedCommands || 0) + (item.failedCommands || 0);
  }
  const cached = safeCount(item.cachedInputTokens);
  if (cached !== null) row.cachedInputTokens = (row.cachedInputTokens ?? 0) + cached;
  row.durationMs += Number.isFinite(item.durationMs) && item.durationMs >= 0 ? item.durationMs : 0;
  if (item.usageKnown !== false && [item.inputTokens, item.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
    row.inputTokens += item.inputTokens;
    row.outputTokens += item.outputTokens;
  } else row.unknownUsageCalls++;
}

function emptyUsage() {
  return { calls: 0, cachedInputTokens: null, inputTokens: 0, outputTokens: 0, unknownUsageCalls: 0, durationMs: 0 };
}

function knownUsage(row) {
  return row.calls && row.unknownUsageCalls === row.calls ? { ...row, inputTokens: null, outputTokens: null } : row;
}

export function summarizeReceipts(receipts = []) {
  const total = emptyUsage();
  const roles = new Map();
  const stages = new Map();
  const routes = new Map();
  for (const item of receipts) {
    if (!item || typeof item !== 'object') continue;
    const role = item.role || 'unknown';
    const stage = receiptStage(item);
    if (!roles.has(role)) roles.set(role, emptyUsage());
    if (!stages.has(stage)) stages.set(stage, emptyUsage());
    addReceipt(total, item);
    addReceipt(roles.get(role), item);
    addReceipt(stages.get(stage), item);
    if (item.executor && item.targetId) {
      const key = JSON.stringify([stage, item.executor, item.targetId, item.model]);
      if (!routes.has(key)) routes.set(key, { stage, label: stageLabels[stage], executor: item.executor,
        targetId: item.targetId, model: item.model, ...emptyUsage() });
      addReceipt(routes.get(key), item);
    }
  }
  const tokens = total.inputTokens + total.outputTokens;
  const byStage = Array.from(stages, ([stage, row]) => ({
    stage, label: stageLabels[stage], ...knownUsage(row),
    sharePct: tokens && row.calls > row.unknownUsageCalls
      ? Math.round((row.inputTokens + row.outputTokens) * 1000 / tokens) / 10 : null,
  }));
  const { durationMs, ...usage } = knownUsage(total);
  return { ...usage, totalDurationMs: durationMs, byRole: Object.fromEntries(Array.from(roles, ([role, row]) => [role, knownUsage(row)])), byStage,
    ...(routes.size ? { byRoute: [...routes.values()].map(knownUsage) } : {}) };
}
