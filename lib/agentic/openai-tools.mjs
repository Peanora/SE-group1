// OpenAI's stateless tool protocol returns opaque continuation items. Keep
// them in memory only. The handle survives message copies but is omitted from
// JSON, prompt archives, checkpoints, tool arguments, receipts and logs.
const reference = Symbol('native continuation');
const continuations = new WeakMap();

export function carryContinuation(response) {
  return response[reference] ? { [reference]: response[reference] } : {};
}

function asInput(message) {
  if (message.role === 'tool') {
    return [{ type: 'function_call_output', call_id: message.tool_call_id, output: String(message.content ?? '') }];
  }
  const parts = [];
  if (message.content) parts.push({ role: message.role, content: message.content });
  const calls = message.tool_calls ?? [];
  const attached = continuations.get(message[reference]);
  for (const [index, call] of calls.entries()) {
    if (attached?.has(call.id)) parts.push(...attached.get(call.id));
    parts.push({ type: 'function_call', call_id: call.id || 'call_' + (index + 1),
      name: call.function.name, arguments: call.function.arguments || '{}' });
  }
  return parts;
}

export function useNativeTools(chat, enabled) {
  return enabled === true && chat.tools?.length > 0 && /^gpt-5\.4(?:-|$)/u.test(chat.model)
    && chat.reasoning_effort !== 'none';
}

export function nativeToolsPayload(chat) {
  const choice = chat.tool_choice;
  return {
    model: chat.model, store: false, include: ['reasoning.encrypted_content'],
    reasoning: { effort: chat.reasoning_effort || 'low' },
    max_output_tokens: chat.max_completion_tokens,
    input: chat.messages.flatMap(asInput),
    tools: chat.tools.map(({ function: f }) => ({ name: f.name, type: 'function', strict: false,
      description: f.description, parameters: f.parameters ?? { type: 'object', properties: {} } })),
    tool_choice: choice?.type === 'function' ? { type: 'function', name: choice.function.name } : choice,
  };
}

function nativeError() {
  return Object.assign(new Error('模型服务没有返回可用的工具响应。'), { code: 'invalid_model_response' });
}

function collectFunctionCalls(items, message) {
  const state = new Map();
  const text = [];
  let pending = [];
  for (const item of items) {
    if (item.type === 'reasoning' && typeof item.encrypted_content === 'string') {
      pending.push({ type: 'reasoning', id: item.id, summary: [], encrypted_content: item.encrypted_content });
    } else if (item.type === 'message') {
      for (const part of item.content ?? []) if (part.type === 'output_text') text.push(part.text);
    } else if (item.type === 'function_call') {
      if (!item.call_id || !item.name || typeof item.arguments !== 'string') throw nativeError();
      if (pending.length) state.set(item.call_id, pending);
      pending = [];
      message.tool_calls.push({ id: item.call_id, function: { name: item.name, arguments: item.arguments } });
    }
  }
  message.content = text.join('\n');
  if (state.size) {
    message[reference] = {};
    continuations.set(message[reference], state);
  }
}

export function nativeToolsEnvelope(raw) {
  if (!['completed', 'incomplete'].includes(raw?.status) || !Array.isArray(raw.output)) throw nativeError();
  const message = { content: '', tool_calls: [] };
  let reason = 'stop';
  if (raw.status === 'incomplete') {
    // A partial argument must never reach a tool.
    reason = raw.incomplete_details?.reason === 'max_output_tokens' ? 'length' : 'content_filter';
  } else {
    collectFunctionCalls(raw.output, message);
    if (message.tool_calls.length) reason = 'tool_calls';
  }
  const cachedTokens = raw.usage?.input_tokens_details?.cached_tokens ?? null;
  return {
    choices: [{ finish_reason: reason, message }],
    usage: {
      prompt_tokens: raw.usage?.input_tokens,
      completion_tokens: raw.usage?.output_tokens,
      ...(Number.isSafeInteger(cachedTokens) ? { prompt_tokens_details: { cached_tokens: cachedTokens } } : {}),
    },
  };
}
