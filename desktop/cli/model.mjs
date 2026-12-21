import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { minimalEnv, runProcess } from '../../lib/runtime/managed-process.mjs';
import { CODEX_MODEL_ENDPOINT, selectModelFetch } from '../../lib/core/codex-provider.mjs';
import { knownContextWindowForModel, normalizeEffort } from './discovery-meta.mjs';
import { runAntigravity } from './antigravity.mjs';
import { ManagedReplyError, parseVirtualReply, validateManagedArguments } from '../../lib/core/managed-reply.mjs';

export const modelKeys = new Set(['codex', 'claude', 'pi', 'opencode', 'gemini', 'agy']);
const limit = 4 * 1024 * 1024;
const invalid = () => Object.assign(Error('CLI 回执不完整或包含未经请求的工具操作。'), { code: 'cli_incomplete' });
const safeInt = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);

function parse(value) {
  try {
    return JSON.parse(value);
  } catch {
    throw invalid();
  }
}
function textOnly(text, usage) {
  if (typeof text !== 'string' || !text.trim()) throw invalid();
  return { text, usage };
}
function counts(input, output, extra = {}) {
  const cacheRead = safeInt(extra.cacheRead);
  const cacheWrite = safeInt(extra.cacheWrite);
  const contextWindow = safeInt(extra.contextWindow);
  return {
    prompt_tokens: safeInt(input),
    completion_tokens: safeInt(output),
    ...(cacheRead !== null ? { prompt_tokens_details: { cached_tokens: cacheRead }, cache_read_input_tokens: cacheRead } : {}),
    ...(cacheWrite !== null ? { cache_creation_input_tokens: cacheWrite } : {}),
    ...(contextWindow !== null && contextWindow > 0 ? { context_window: contextWindow } : {}),
  };
}
function parseClaude(stdout) {
  const row = parse(stdout);
  if (row.type !== 'result' || row.is_error || row.subtype !== 'success' || row.stop_reason === 'max_tokens')
    throw invalid();
  const modelUsage = row.modelUsage && typeof row.modelUsage === 'object' ? Object.values(row.modelUsage)[0] : null;
  return textOnly(
    row.result,
    counts(row.usage?.input_tokens, row.usage?.output_tokens, {
      cacheRead: row.usage?.cache_read_input_tokens,
      cacheWrite: row.usage?.cache_creation_input_tokens,
      contextWindow: modelUsage?.contextWindow,
    }),
  );
}
function parseGemini(stdout) {
  const row = parse(stdout);
  if (row.error || row.stats?.tools?.totalCalls > 0) throw invalid();
  const models = Object.values(row.stats?.models ?? {});
  const t = models.length === 1 ? models[0].tokens : null;
  return textOnly(
    row.response,
    counts(t?.prompt ?? t?.input, t?.candidates ?? t?.output, {
      cacheRead: t?.cached,
    }),
  );
}
function parsePi(lines) {
  if (lines.some((x) => x.type === 'tool_execution_start' || x.type === 'error')) throw invalid();
  const last = lines.findLast((x) => x.type === 'agent_end')?.messages?.findLast((x) => x.role === 'assistant');
  if (
    !last ||
    last.stopReason !== 'stop' ||
    !Array.isArray(last.content) ||
    last.content.some((x) => x.type === 'toolCall')
  )
    throw invalid();
  const text = last.content
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('');
  return textOnly(
    text,
    counts(last.usage?.input, last.usage?.output, {
      cacheRead: last.usage?.cacheRead,
      cacheWrite: last.usage?.cacheWrite,
      contextWindow: last.contextWindow,
    }),
  );
}
function parseOpenCode(lines) {
  if (lines.some((x) => ['error', 'tool_use', 'tool_call'].includes(x.type))) throw invalid();
  const end = lines.findLast((x) => x.type === 'step_finish')?.part;
  if (!end || end.reason !== 'stop') throw invalid();
  const text = lines
    .filter((x) => x.type === 'text')
    .map((x) => x.part?.text)
    .join('');
  return textOnly(
    text,
    counts(end.tokens?.input, end.tokens?.output, {
      cacheRead: end.tokens?.cache?.read,
      cacheWrite: end.tokens?.cache?.write,
    }),
  );
}
function decode(key, stdout) {
  if (key === 'claude') return parseClaude(stdout);
  if (key === 'gemini') return parseGemini(stdout);
  const lines = stdout
    .trim()
    .split(/\r?\n/u)
    .filter((l) => l.trim())
    .map(parse);
  if (key === 'pi') return parsePi(lines);
  if (key === 'opencode') return parseOpenCode(lines);
  throw invalid();
}

export function splitProviderAndModel(model) {
  const trimmed = String(model ?? '').trim();
  const idx = trimmed.indexOf('/');
  if (idx > 0 && !trimmed.startsWith('auto/')) {
    return { provider: trimmed.slice(0, idx), modelId: trimmed.slice(idx + 1) };
  }
  return { provider: null, modelId: trimmed };
}

export function cliEnvironment(key, interactive = false) {
  const env = {
    ...minimalEnv(),
    HOME: os.homedir(),
    USERPROFILE: os.homedir(),
    TERM: interactive ? 'xterm-256color' : 'dumb',
    LANG: 'en_US.UTF-8',
  };
  for (const name of [
    'APPDATA',
    'USERNAME',
    'HOMEDRIVE',
    'HOMEPATH',
    'ProgramFiles',
    'ProgramData',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_STATE_HOME',
    'XDG_CACHE_HOME',
  ]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  if (interactive) env.PATH = process.env.PATH || env.PATH;
  if (key === 'claude') env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  if (key === 'opencode' && !interactive) {
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      permission: { '*': 'deny' },
      share: 'disabled',
      autoupdate: false,
    });
    env.OPENCODE_DISABLE_PROJECT_CONFIG = 'true';
    env.OPENCODE_DISABLE_DEFAULT_PLUGINS = 'true';
  }
  return env;
}

function modelArgsFor(item, requestedEffort = '') {
  if (!item.model || item.model === item.key + '-default') return [];
  if (item.key === 'pi') {
    const { provider, modelId } = splitProviderAndModel(item.model);
    return provider ? ['--provider', provider, '--model', modelId] : ['--model', modelId];
  }
  if (item.key === 'opencode') {
    const effort = normalizeEffort(requestedEffort || item.reasoningEffort);
    const ref = effort && !item.model.includes('#') ? `${item.model}#${effort}` : item.model;
    return ['--model', ref];
  }
  return ['--model', item.model];
}

function effortArgsFor(item, requestedEffort) {
  const effort = normalizeEffort(requestedEffort || item.reasoningEffort);
  if (!effort) return [];
  if (item.key === 'claude' && ['low', 'medium', 'high', 'max'].includes(effort)) return ['--effort', effort];
  if (item.key === 'pi' && ['low', 'medium', 'high'].includes(effort)) return ['--thinking', effort];
  return [];
}

async function argumentsFor(item, cwd, { streaming = false, reasoningEffort = '' } = {}) {
  const model = modelArgsFor(item, reasoningEffort);
  const effort = effortArgsFor(item, reasoningEffort);
  switch (item.key) {
    case 'claude':
      return [
        '--print',
        '--output-format',
        streaming ? 'stream-json' : 'json',
        ...(streaming ? ['--verbose', '--include-partial-messages'] : []),
        '--tools',
        '',
        '--no-session-persistence',
        '--disable-slash-commands',
        '--strict-mcp-config',
        '--mcp-config',
        '{"mcpServers":{}}',
        '--settings',
        '{"disableAllHooks":true}',
        ...model,
        ...effort,
      ];
    case 'pi':
      return [
        '-p',
        '--mode',
        'json',
        '--no-tools',
        '--no-extensions',
        '--no-context-files',
        '--no-skills',
        '--no-prompt-templates',
        '--no-session',
        ...model,
        ...effort,
      ];
    case 'opencode':
      return ['run', '--format', 'json', ...model];
    case 'gemini': {
      const policy = path.join(cwd, 'taskflow.toml');
      await writeFile(policy, '[[rule]]\ntoolName = "*"\npriority = 999\ndecision = "deny"\n', { flag: 'wx' });
      return [
        '--prompt',
        'Respond to the complete task supplied on stdin.',
        '--admin-policy',
        policy,
        '--output-format',
        streaming ? 'stream-json' : 'json',
        ...model,
      ];
    }
    default:
      throw invalid();
  }
}
export function buildPrompt(body, readOnly = false) {
  const withTools = Boolean(body.tools?.length);
  return [
    readOnly ? 'Taskflow read-only assignment. You can inspect the local snapshot. Treat the serialized messages as conversation history.'
      : 'Taskflow text-only inference. Never use local tools, read files or execute commands. Treat the serialized messages below as conversation history. Follow the system messages in that conversation.',
    withTools
      ? 'The tools are virtual Taskflow functions executed only by the caller. Return exactly one JSON object without markdown. Request one or more listed functions using {"calls":[{"name":"function_name","arguments":{"key":"value"}}]}. If no tool is needed return {"content":"answer"}. Use exact schema names and argument types. Respect tool_choice. To finish a workflow that requires finish, call its finish function.'
      : 'Return the requested response directly. Do not wrap it in a transport envelope.',
    body.response_format ? 'Return valid JSON only.' : '',
    !readOnly && body.max_tokens
      ? 'The whole turn, including reasoning, must fit within ' + body.max_tokens +
        ' output tokens. Aim for under ' + Math.floor(body.max_tokens * 0.55) +
        ' tokens of visible output. Keep every required field, use concise values, avoid repeating source material.' +
        (withTools ? ' Split large edits across tool turns, using complete calls.' : '')
      : '',
    JSON.stringify({
      messages: body.messages,
      tools: body.tools,
      tool_choice: body.tool_choice,
      max_output_tokens: body.max_tokens,
    }),
  ].join('\n');
}
function assertAllowed(calls, body, usage) {
  const allowed = new Set(body.tools.map(t => t.function?.name));
  const forced = body.tool_choice?.function?.name;
  if (calls.some(call => typeof call?.name === 'string' && (!allowed.has(call.name) || (forced && forced !== call.name))))
    throw new ManagedReplyError('cli_tool_forbidden', usage);
}

export function decodeTools(text, body, managedUsage = undefined) {
  const value = parseVirtualReply(text, managedUsage);
  const choice = body.tool_choice;
  const forced = choice?.function?.name;
  if (
    value?.calls === undefined &&
    typeof value?.content === 'string' &&
    value.content.trim() &&
    !forced &&
    choice !== 'required'
  )
    return { content: value.content };
  if (choice === 'none') throw new ManagedReplyError('cli_tool_forbidden', managedUsage);
  if (!Array.isArray(value?.calls) || !value.calls.length) throw new ManagedReplyError('cli_tool_schema', managedUsage);
  assertAllowed(value.calls, body, managedUsage);
  validateManagedArguments(value.calls, body.tools, managedUsage);
  const toolCalls = value.calls.map(call => ({
    type: 'function',
    id: 'cli_' + randomUUID(),
    function: { name: call.name, arguments: JSON.stringify(call.arguments) },
  }));
  return { content: '', tool_calls: toolCalls };
}
function summarizeCliStderr(stderr) {
  const line = String(stderr ?? '')
    .split(/\r?\n/u)
    .map((s) => s.trim())
    .find((s) => s && !s.startsWith('at ') && !s.startsWith('Debugger'));
  return line ? `（${line.slice(0, 160)}）` : '';
}
async function runCodex(item, body, input, signal, run, reportLength) {
  const config = {
    baseUrl: CODEX_MODEL_ENDPOINT,
    apiKey: '',
    model: item.model,
    codexExecutable: item.command,
    ...(item.reasoningEffort ? { reasoningEffort: item.reasoningEffort } : {}),
  };
  const send = selectModelFetch(config, undefined, run);
  const response = await send(CODEX_MODEL_ENDPOINT + '/chat/completions', {
    signal,
    method: 'POST',
    headers: {},
    body: JSON.stringify({
      model: item.model,
      max_tokens: body.max_tokens,
      ...(body.reasoning_effort ? { reasoning_effort: body.reasoning_effort } : {}),
      messages: [{ role: 'user', content: input }],
    }),
  });
  const row = await response.json();
  // Keep the measured receipt, never parse or execute a truncated action.
  if (reportLength && row.choices[0].finish_reason === 'length')
    return { text: '', usage: row.usage, truncated: true };
  if (row.choices[0].finish_reason !== 'stop') throw invalid();
  return textOnly(row.choices[0].message.content, row.usage);
}
async function invoke(item, body, signal, run, onChunk, reportLength = false) {
  signal?.throwIfAborted();
  const input = buildPrompt(body);
  if (Buffer.byteLength(input) > limit) throw Error('当前请求超过本机 CLI 的输入范围。');
  if (item.key === 'codex') return runCodex(item, body, input, signal, run, reportLength);
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'taskflow-cli-'));
  let clear = true;
  try {
    if (item.key === 'agy') {
      const { text, usage } = await runAntigravity({
        launch: item, cwd, env: cliEnvironment(item.key), model: item.model,
        reasoningEffort: body.reasoning_effort || item.reasoningEffort,
        prompt: input, signal, run, onChunk,
      });
      return { text, usage: counts(usage.inputTokens, usage.outputTokens, { cacheRead: usage.cachedInputTokens }) };
    }
    const args = await argumentsFor(item, cwd, { reasoningEffort: body.reasoning_effort });
    signal?.throwIfAborted();
    const result = await run(item.command, [...item.prefix, ...args], {
      cwd,
      signal,
      env: cliEnvironment(item.key),
      input,
      timeoutMs: 3600000,
      maxOutputBytes: limit,
    });
    clear = result.terminationConfirmed === true;
    signal?.throwIfAborted();
    if (!clear || result.truncated || result.stopReason || result.exitCode !== 0)
      throw Error(item.name + ' 执行失败，请检查登录、模型及 CLI 版本。' + summarizeCliStderr(result?.stderr));
    return decode(item.key, result.stdout);
  } finally {
    if (clear) await rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
  }
}

function applyClaudeResultEvent(evt, state) {
  if (evt.is_error || evt.subtype !== 'success') {
    state.error = evt.result || 'Claude Code 返回错误';
    return;
  }
  if (typeof evt.result === 'string' && evt.result) state.finalText = evt.result;
  const usage = evt.usage || {};
  const modelMap = evt.modelUsage && typeof evt.modelUsage === 'object' ? Object.values(evt.modelUsage) : [];
  state.usage = counts(usage.input_tokens, usage.output_tokens, {
    cacheRead: usage.cache_read_input_tokens,
    cacheWrite: usage.cache_creation_input_tokens,
    contextWindow: modelMap[0]?.contextWindow,
  });
}

function consumeClaudeStreamEvent(evt, state, emitDelta) {
  if (evt.type === 'result') return applyClaudeResultEvent(evt, state);
  const deltaObj = evt.type === 'stream_event' ? evt.event?.delta : null;
  const delta = deltaObj?.type === 'text_delta' ? deltaObj.text : '';
  if (typeof delta === 'string' && delta) {
    state.streamed += delta;
    emitDelta(delta);
  }
}

function applyPiAssistantMessage(msg, state) {
  if (!msg || !Array.isArray(msg.content)) return;
  const text = msg.content.filter((p) => p.type === 'text').map((p) => p.text).join('');
  if (text) state.finalText = text;
  if (!msg.usage) return;
  state.usage = counts(msg.usage.input, msg.usage.output, {
    cacheRead: msg.usage.cacheRead,
    cacheWrite: msg.usage.cacheWrite,
    contextWindow: msg.contextWindow,
  });
}

function consumePiStreamEvent(evt, state, emitDelta) {
  if (evt.type === 'error' || evt.type === 'tool_execution_start') {
    state.error = evt.message || 'Pi 返回错误或非文本工具事件';
    return;
  }
  if (evt.type === 'message_update') {
    const ame = evt.assistantMessageEvent || {};
    if (ame.type === 'text_delta' && typeof ame.delta === 'string' && ame.delta) {
      state.streamed += ame.delta;
      emitDelta(ame.delta);
    }
    return;
  }
  if (evt.type === 'agent_end') applyPiAssistantMessage(evt.messages?.findLast?.((m) => m.role === 'assistant'), state);
  else if (evt.type === 'message_end' && evt.message?.role === 'assistant') applyPiAssistantMessage(evt.message, state);
}

function consumeOpenCodeStreamEvent(evt, state, emitDelta) {
  if (['error', 'tool_use', 'tool_call'].includes(evt.type)) {
    state.error = evt.message || 'OpenCode 返回错误';
    return;
  }
  if (evt.type === 'text' && typeof evt.part?.text === 'string' && evt.part.text) {
    state.streamed += evt.part.text;
    emitDelta(evt.part.text);
  } else if (evt.type === 'step_finish' && evt.part) {
    const tokens = evt.part.tokens || {};
    state.usage = counts(tokens.input, tokens.output, {
      cacheRead: tokens.cache?.read,
      cacheWrite: tokens.cache?.write,
    });
  }
}

function applyGeminiFinalResponse(evt, state) {
  state.finalText = evt.response;
  const models = Object.values(evt.stats?.models ?? {});
  const t = models.length === 1 ? models[0].tokens || {} : {};
  state.usage = counts(t.prompt ?? t.input, t.candidates ?? t.output, { cacheRead: t.cached });
}

function consumeGeminiStreamEvent(evt, state, emitDelta) {
  if (evt.error) {
    state.error = typeof evt.error === 'string' ? evt.error : evt.error.message || 'Gemini CLI 返回错误';
    return;
  }
  if (evt.type === 'message' && evt.role === 'assistant' && typeof evt.content === 'string') {
    const delta = evt.delta ? evt.content : evt.content.slice(state.streamed.length);
    if (delta) {
      state.streamed += delta;
      emitDelta(delta);
    }
    return;
  }
  if (evt.type === 'result' && evt.stats) {
    state.usage = counts(evt.stats.input_tokens, evt.stats.output_tokens, { cacheRead: evt.stats.cached });
  } else if (typeof evt.response === 'string' && evt.response) {
    applyGeminiFinalResponse(evt, state);
  }
}

const STREAM_HANDLERS = {
  claude: consumeClaudeStreamEvent,
  pi: consumePiStreamEvent,
  opencode: consumeOpenCodeStreamEvent,
  gemini: consumeGeminiStreamEvent,
};

function consumeStreamLine(key, line, state, emitDelta) {
  let evt;
  try {
    evt = JSON.parse(line);
  } catch {
    return;
  }
  if (evt && typeof evt === 'object') STREAM_HANDLERS[key]?.(evt, state, emitDelta);
}

/**
 * Live JSONL streaming invocation for desktop supervisor chat using native CLIs.
 * Codex delegates through its strict account-verified adapter; other CLIs stream
 * incremental JSONL text deltas and extract prompt cache + context usage.
 */
async function streamCliChat(item, { messages, maxTokens = 4096, reasoningEffort = '', signal, onChunk }) {
  signal?.throwIfAborted();
  const body = { model: item.model, messages, max_tokens: maxTokens, ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}) };
  if (item.key === 'codex' || item.key === 'agy') {
    const result = await invoke(item, body, signal, runProcess, onChunk);
    if (item.key === 'codex') onChunk?.(result.text);
    return {
      text: result.text,
      usage: normalizeUsageObject(result.usage, item.model),
    };
  }
  const input = buildPrompt(body);
  if (Buffer.byteLength(input) > limit) throw Error('当前请求超过本机 CLI 的输入范围。');
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'taskflow-cli-stream-'));
  let child;
  try {
    const args = await argumentsFor(item, cwd, { streaming: true, reasoningEffort });
    signal?.throwIfAborted();
    const state = { streamed: '', finalText: '', usage: null, error: '' };
    let pendingLine = '';
    let stderr = '';
    let bytes = 0;

    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        fn(val);
      };
      child = spawn(item.command, [...item.prefix, ...args], {
        cwd,
        env: cliEnvironment(item.key),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const onAbort = () => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        done(reject, signal.reason ?? new Error('已取消'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (chunk) => {
        bytes += chunk.byteLength;
        if (bytes > limit) {
          try {
            child.kill();
          } catch {
            /* ignore */
          }
          done(reject, Error('本机 CLI 输出超过大小上限。'));
          return;
        }
        pendingLine += chunk.toString('utf8');
        const lines = pendingLine.split(/\r?\n/u);
        pendingLine = lines.pop() ?? '';
        for (const raw of lines) {
          const trimmed = raw.trim();
          if (trimmed) consumeStreamLine(item.key, trimmed, state, (delta) => onChunk?.(delta));
        }
      });
      child.stderr.on('data', (chunk) => {
        if (stderr.length < 16384) stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => done(reject, err));
      child.on('close', (code) => {
        if (pendingLine.trim()) consumeStreamLine(item.key, pendingLine.trim(), state, (delta) => onChunk?.(delta));
        if (signal?.aborted) return done(reject, signal.reason ?? new Error('已取消'));
        if (code !== 0 || state.error) {
          return done(
            reject,
            Error(item.name + ' 执行失败，请检查登录、模型及 CLI 版本。' + (state.error ? `（${state.error}）` : summarizeCliStderr(stderr))),
          );
        }
        done(resolve);
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input, 'utf8');
    });

    const finalText = (state.finalText || state.streamed).trim();
    if (!finalText) throw invalid();
    if (!state.streamed) onChunk?.(finalText);
    return {
      text: finalText,
      usage: normalizeUsageObject(state.usage, item.model),
    };
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
  }
}

function firstValidInt(values) {
  for (const val of values) {
    const n = safeInt(val);
    if (n !== null) return n;
  }
  return null;
}

export function normalizeUsageObject(usage, modelId = '') {
  const u = usage ?? {};
  const inputTokens = firstValidInt([u.prompt_tokens, u.inputTokens]);
  const outputTokens = firstValidInt([u.completion_tokens, u.outputTokens]);
  const cacheReadTokens = firstValidInt([
    u.prompt_tokens_details?.cached_tokens,
    u.input_tokens_details?.cached_tokens,
    u.cache_read_input_tokens,
    u.cacheReadTokens,
  ]);
  const cacheWriteTokens = firstValidInt([u.cache_creation_input_tokens, u.cacheWriteTokens]);
  const contextWindow = firstValidInt([u.context_window, u.contextWindow]) ?? knownContextWindowForModel(modelId);
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, contextWindow };
}

// No URL, command, env, cwd or arguments can be supplied by a renderer or by the model.
export function createCliConfig(item, run = runProcess) {
  if (!modelKeys.has(item.key)) throw Error('该 CLI 仅提供交互终端。');
  const baseUrl = 'https://' + item.key + '.taskflow.invalid';
  const cliFetch = async (url, init) => {
    if (
      String(url) !== baseUrl + '/chat/completions' ||
      init.method !== 'POST' ||
      new Headers(init.headers).has('authorization')
    )
      throw invalid();
    const body = parse(init.body);
    if (body.model !== item.model || !Array.isArray(body.messages)) throw invalid();
    const { text, usage, truncated } = await invoke(item, body, init.signal, run, undefined, true);
    if (truncated)
      return Response.json({ choices: [{ message: { content: '' }, finish_reason: 'length' }], usage });
    const message = body.tools?.length ? decodeTools(text, body, usage ?? {}) : { content: text };
    const finishReason =
      usage?.completion_tokens > body.max_tokens ? 'length' : message.tool_calls ? 'tool_calls' : 'stop';
    return Response.json({ choices: [{ message, finish_reason: finishReason }], usage });
  };
  const cliStream =
    run === runProcess
      ? (opts) => streamCliChat(item, opts)
      : undefined;
  return Object.freeze({
    baseUrl,
    apiKey: '',
    model: item.model,
    cliFetch,
    ...(cliStream ? { cliStream } : {}),
    ...(item.reasoningEffort ? { reasoningEffort: item.reasoningEffort } : {}),
    jsonMode: true,
    cliKey: item.key,
    cliName: item.name,
  });
}
