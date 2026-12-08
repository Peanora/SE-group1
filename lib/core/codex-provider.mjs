import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rmdir, stat } from 'node:fs/promises';
import { minimalEnv, runProcess } from '../runtime/managed-process.mjs';

export const CODEX_PROVIDER_ID = 'codex-local';
export const CODEX_MODEL_DEFAULT = 'codex-default';
export const CODEX_MODEL_ENDPOINT = 'https://codex.taskflow.invalid';
const CODEX_URL = `${CODEX_MODEL_ENDPOINT}/chat/completions`;
const VERSION_FLAGS = ['--ignore-user-config', '--ignore-rules', '--ephemeral', '--json'];
const MAX_WIRE_BYTES = 4 * 1024 * 1024;
const MAX_REQUEST_TIME_MS = 60 * 60 * 1000;
export const CODEX_HOST_CONCURRENCY = 4;
const providerError = (code, message) => Object.assign(new Error(message), { code });
const setting = (key, value) => ['-c', `${key}=${value}`];
const goodProcess = result => result?.exitCode === 0 && result.terminationConfirmed && !result.stopReason && !result.truncated;
const queue = new Set();
let active = 0;

function takeCodexSlot(signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancelled = () => { queue.delete(start); reject(signal.reason); };
    const start = () => {
      signal?.removeEventListener('abort', cancelled);
      active += 1;
      resolve(() => {
        active -= 1;
        const next = queue.values().next().value;
        if (queue.delete(next)) next();
      });
    };
    if (active < CODEX_HOST_CONCURRENCY) start();
    else {
      queue.add(start);
      signal?.addEventListener('abort', cancelled, { once: true });
    }
  });
}

export function isCodexExecutable(filename) {
  return typeof filename === 'string' && filename.length <= 2000 && path.isAbsolute(filename)
    && filename.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(filename)
    && (process.platform === 'win32' ? /\.exe$/iu.test(filename) : !/\.(?:ps1|cmd|bat)$/iu.test(filename));
}

export function isCodexModel(config) {
  return config?.baseUrl === CODEX_MODEL_ENDPOINT && config.apiKey === '' && isCodexExecutable(config.codexExecutable);
}

function codexEnv() {
  // Keep the native CLI's standard authentication store. Do not read it in
  // Taskflow or inherit API keys, providers, shell hooks, or a desktop session.
  return minimalEnv({ CODEX_HOME: path.join(os.homedir(), '.codex') });
}

const loginStatus = (executable, options, run) => run(executable, ['login', 'status', ...setting('forced_login_method', '"chatgpt"')], options);
const signedIn = result => goodProcess(result) && /^Logged in using ChatGPT\.?$/mu.test(`${result.stdout}\n${result.stderr}`);

export async function probeCodexAccount(executable, { run = runProcess } = {}) {
  if (!isCodexExecutable(executable)) return false;
  try {
    if (!(await stat(executable)).isFile()) return false;
    const options = { cwd: path.dirname(executable), env: codexEnv(), timeoutMs: 5000, maxOutputBytes: 64 * 1024 };
    const help = await run(executable, ['exec', '--help'], options);
    return goodProcess(help) && VERSION_FLAGS.every(flag => help.stdout.includes(flag)) && signedIn(await loginStatus(executable, options, run));
  } catch { return false; }
}

function decodeTurn(stdout) {
  let thread = false, started = false, completed = false, finalText, usage;
  const invalid = () => providerError('codex_receipt_invalid', '本机 Codex 回执不完整或包含非文本工具操作。');
  for (const line of stdout.split(/\r?\n/u).filter(line => line.trim())) {
    let event;
    try { event = JSON.parse(line); } catch { throw invalid(); }
    if (completed || !event || typeof event !== 'object') throw invalid();
    switch (event.type) {
      case 'thread.started':
        if (thread || typeof event.thread_id !== 'string') throw invalid();
        thread = true;
        break;
      case 'turn.started':
        if (!thread || started) throw invalid();
        started = true;
        break;
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        // Codex JSONL encodes startup configuration warnings as completed
        // ErrorItems. Fatal transport/turn errors are separate top-level events.
        if (thread && !started && event.type === 'item.completed' && event.item?.type === 'error'
          && typeof event.item.message === 'string') break;
        if (!started || !['agent_message', 'reasoning'].includes(event.item?.type)) throw invalid();
        if (event.type === 'item.completed' && event.item.type === 'agent_message') finalText = event.item.text;
        break;
      case 'turn.completed':
        if (!started) throw invalid();
        completed = true;
        usage = event.usage;
        break;
      default:
        throw invalid();
    }
  }
  if (!completed || typeof finalText !== 'string' || !finalText.trim()) throw invalid();
  const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  return { content: finalText, usage: { prompt_tokens: tokenCount(usage?.input_tokens), completion_tokens: tokenCount(usage?.output_tokens) } };
}

/** A private adapter to the existing model receipt boundary. No HTTP relay is exposed. */
export function selectModelFetch(config, fetchImpl, run = runProcess) {
  if (config?.baseUrl !== CODEX_MODEL_ENDPOINT && config?.codexExecutable === undefined) return fetchImpl;
  return async (url, { body, headers, method, signal, nativeRequest } = {}) => {
    if (!isCodexModel(config) || String(url) !== CODEX_URL || method !== 'POST' || new Headers(headers).has('authorization')) {
      throw providerError('codex_config_invalid', '本机 Codex 的模型或传输入口无效。');
    }
    signal?.throwIfAborted();
    let request;
    try { request = typeof body === 'string' && Buffer.byteLength(body) <= MAX_WIRE_BYTES ? JSON.parse(body) : null; }
    catch { /* A malformed adapter request fails without starting Codex. */ }
    if (!request || request.model !== config.model || request.tools || request.tool_choice
      || !Number.isSafeInteger(request.max_tokens) || request.max_tokens <= 0 || !Array.isArray(request.messages)
      || !request.messages.length || request.messages.some(item => !['system', 'user'].includes(item?.role) || typeof item.content !== 'string')) {
      throw providerError('codex_request_invalid', '本机 Codex 仅接受平台定义的纯文本模型请求。');
    }
    const nativeTimeout = nativeRequest?.timeoutMs ?? MAX_REQUEST_TIME_MS;
    if (!Number.isSafeInteger(nativeTimeout) || nativeTimeout < 1 || nativeTimeout > MAX_REQUEST_TIME_MS) {
      throw providerError('codex_request_invalid', '本机 Codex 请求时限无效。');
    }
    const release = await takeCodexSlot(signal);
    let cwd, dispatched = false, result, responseComplete = false;
    let mayRemove = true;
    try {
      signal?.throwIfAborted();
      const env = codexEnv();
      await mkdir(os.tmpdir(), { recursive: true });
      cwd = await mkdtemp(path.join(os.tmpdir(), 'taskflow-codex-'));
      const options = { cwd, env, signal, timeoutMs: 5000, maxOutputBytes: 64 * 1024 };
      const auth = await loginStatus(config.codexExecutable, options, run);
      mayRemove = auth?.terminationConfirmed === true;
      if (!signedIn(auth)) {
        signal?.throwIfAborted();
        throw providerError('codex_login_required', '本机 Codex 需要已登录的 ChatGPT 账户。');
      }
      signal?.throwIfAborted();
      const args = ['exec', ...VERSION_FLAGS, '--sandbox', 'read-only', '--skip-git-repo-check', '--color', 'never',
        ...setting('approval_policy', '"never"'), ...setting('model_provider', '"openai"'), ...setting('forced_login_method', '"chatgpt"'),
        ...setting('web_search', '"disabled"'), ...setting('mcp_servers', '{}'), ...setting('project_doc_max_bytes', '0'),
        ...['apps', 'plugins', 'hooks', 'shell_tool', 'unified_exec', 'multi_agent_v2', 'view_image', 'image_generation'].flatMap(name => setting(`features.${name}`, 'false')),
        ...setting('skills.bundled.enabled', 'false'), ...setting('skills.include_instructions', 'false'),
        ...(config.model === CODEX_MODEL_DEFAULT ? [] : ['--model', config.model]), '-'];
      const input = [
        'This is a text-only Taskflow model request. Use no tools. Follow the system message and return only the requested response.',
        `Keep the response within ${request.max_tokens} output tokens.`,
        ...request.messages.map(message => `${message.role === 'system' ? 'Task instructions' : 'Task input'}:\n${message.content}`),
      ].join('\n\n');
      nativeRequest?.onDispatch?.();
      dispatched = true;
      result = await run(config.codexExecutable, args, { ...options, input, timeoutMs: nativeTimeout, maxOutputBytes: MAX_WIRE_BYTES });
      mayRemove = result?.terminationConfirmed === true;
      if (result?.pid === null && result?.stopReason === 'cancelled' && mayRemove) dispatched = false;
      let decoded;
      if (mayRemove && !result.truncated) {
        // The complete native turn remains usable if the process was stopped
        // after it wrote the final event. A partial stream never proves usage.
        try { decoded = decodeTurn(result.stdout); }
        catch (error) { if (goodProcess(result)) throw error; }
      }
      if (!decoded) {
        signal?.throwIfAborted();
        if (result?.stopReason === 'timeout') throw providerError('codex_run_timeout', '等待本机 Codex 的完整回执超时。');
        throw providerError('codex_run_failed', '本机 Codex 请求未完成，请核对登录、用量和 CLI 状态。');
      }
      responseComplete = true;
      // The CLI reports actual usage. It has no hard Chat Completions-style max_tokens parameter.
      const finishReason = decoded.usage.completion_tokens > request.max_tokens ? 'length' : 'stop';
      return new Response(JSON.stringify({ choices: [{ finish_reason: finishReason, message: { content: decoded.content } }], usage: decoded.usage }), {
        headers: { 'content-type': 'application/json' },
      });
    } finally {
      try {
        if (cwd && mayRemove) await rmdir(cwd).catch(() => {});
        nativeRequest?.onOutcome?.(Object.freeze({ dispatched,
          terminationConfirmed: dispatched ? result?.terminationConfirmed === true : mayRemove, responseComplete }));
      } finally { release(); }
    }
  };
}
