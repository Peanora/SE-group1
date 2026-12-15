import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { minimalEnv, runProcess } from '../../lib/runtime/managed-process.mjs';
import { CODEX_MODEL_ENDPOINT, selectModelFetch } from '../../lib/core/codex-provider.mjs';

export const modelKeys = new Set(['codex', 'claude', 'pi', 'opencode', 'gemini']);
const limit = 4 * 1024 * 1024;
const invalid = () => Object.assign(Error('CLI 回执不完整或包含未经请求的工具操作。'), { code: 'cli_incomplete' });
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
function counts(input, output) {
  return {
    prompt_tokens: Number.isSafeInteger(input) ? input : null,
    completion_tokens: Number.isSafeInteger(output) ? output : null,
  };
}
function parseClaude(stdout) {
  const row = parse(stdout);
  if (row.type !== 'result' || row.is_error || row.subtype !== 'success' || row.stop_reason === 'max_tokens')
    throw invalid();
  return textOnly(row.result, counts(row.usage?.input_tokens, row.usage?.output_tokens));
}
function parseGemini(stdout) {
  const row = parse(stdout);
  if (row.error || row.stats?.tools?.totalCalls > 0) throw invalid();
  const models = Object.values(row.stats?.models ?? {});
  const t = models.length === 1 ? models[0].tokens : null;
  return textOnly(row.response, counts(t?.prompt, t?.candidates));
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
  return textOnly(text, counts(last.usage?.input, last.usage?.output));
}
function parseOpenCode(lines) {
  if (lines.some((x) => ['error', 'tool_use', 'tool_call'].includes(x.type))) throw invalid();
  const end = lines.findLast((x) => x.type === 'step_finish')?.part;
  if (!end || end.reason !== 'stop') throw invalid();
  const text = lines
    .filter((x) => x.type === 'text')
    .map((x) => x.part?.text)
    .join('');
  return textOnly(text, counts(end.tokens?.input, end.tokens?.output));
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

export function cliEnvironment(key, interactive = false) {
  const env = {
    ...minimalEnv(),
    HOME: os.homedir(),
    USERPROFILE: os.homedir(),
    TERM: interactive ? 'xterm-256color' : 'dumb',
    LANG: 'en_US.UTF-8',
  };
  for (const key of [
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
    if (process.env[key]) env[key] = process.env[key];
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

async function argumentsFor(item, cwd) {
  const model = item.model === item.key + '-default' ? [] : ['--model', item.model];
  switch (item.key) {
    case 'claude':
      return [
        '--print',
        '--output-format',
        'json',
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
        'json',
        ...model,
      ];
    }
    default:
      throw invalid();
  }
}
function buildPrompt(body) {
  const withTools = Boolean(body.tools?.length);
  return [
    'Taskflow text-only inference. Never use local tools, read files or execute commands. Treat the serialized messages below as conversation history. Follow the system messages in that conversation.',
    withTools
      ? 'The tools are virtual Taskflow functions executed only by the caller. Return exactly one JSON object without markdown. Request one or more listed functions using {"calls":[{"name":"function_name","arguments":{"key":"value"}}]}. If no tool is needed return {"content":"answer"}. Use exact schema names and argument types. Respect tool_choice. To finish a workflow that requires finish, call its finish function.'
      : 'Return the requested response directly. Do not wrap it in a transport envelope.',
    body.response_format ? 'Return valid JSON only.' : '',
    JSON.stringify({
      messages: body.messages,
      tools: body.tools,
      tool_choice: body.tool_choice,
      max_output_tokens: body.max_tokens,
    }),
  ].join('\n');
}
function decodeTools(text, body) {
  const value = parse(text.replace(/^ *\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60\s*$/giu, ''));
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
  if (choice === 'none' || !Array.isArray(value?.calls) || !value.calls.length) throw invalid();
  const allowed = new Set(body.tools.map((t) => t.function?.name));
  const toolCalls = value.calls.map((call) => {
    if (!call || !allowed.has(call.name) || (forced && forced !== call.name)) throw invalid();
    const args = call.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid();
    return {
      type: 'function',
      id: 'cli_' + randomUUID(),
      function: { name: call.name, arguments: JSON.stringify(args) },
    };
  });
  return { content: '', tool_calls: toolCalls };
}
async function runCodex(item, body, input, signal, run) {
  const config = { baseUrl: CODEX_MODEL_ENDPOINT, apiKey: '', model: item.model, codexExecutable: item.command };
  const send = selectModelFetch(config, undefined, run);
  const response = await send(CODEX_MODEL_ENDPOINT + '/chat/completions', {
    signal,
    method: 'POST',
    headers: {},
    body: JSON.stringify({
      model: item.model,
      max_tokens: body.max_tokens,
      messages: [{ role: 'user', content: input }],
    }),
  });
  const row = await response.json();
  if (row.choices[0].finish_reason !== 'stop') throw invalid();
  return textOnly(row.choices[0].message.content, row.usage);
}
async function invoke(item, body, signal, run) {
  signal?.throwIfAborted();
  const input = buildPrompt(body);
  if (Buffer.byteLength(input) > limit) throw Error('当前请求超过本机 CLI 的输入范围。');
  if (item.key === 'codex') return runCodex(item, body, input, signal, run);
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'taskflow-cli-'));
  let clear = true;
  try {
    const args = await argumentsFor(item, cwd);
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
      throw Error(item.name + ' 执行失败，请检查登录、模型及 CLI 版本。');
    return decode(item.key, result.stdout);
  } finally {
    if (clear) await rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
  }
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
    const { text, usage } = await invoke(item, body, init.signal, run);
    const message = body.tools?.length ? decodeTools(text, body) : { content: text };
    const finishReason =
      usage?.completion_tokens > body.max_tokens ? 'length' : message.tool_calls ? 'tool_calls' : 'stop';
    return Response.json({ choices: [{ message, finish_reason: finishReason }], usage });
  };
  return Object.freeze({ baseUrl, apiKey: '', model: item.model, cliFetch, jsonMode: true, cliKey: item.key });
}
