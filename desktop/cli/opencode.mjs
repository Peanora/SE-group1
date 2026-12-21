import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import { runProcess } from '../../lib/runtime/managed-process.mjs';
import { normalizeEffort } from './discovery-meta.mjs';
import { ManagedReplyError } from '../../lib/core/managed-reply.mjs';

const COMMAND_TOOLS = new Set(['bash', 'shell', 'run_command', 'command', 'terminal']);
const WRITE_TOOLS = new Set(['write', 'edit', 'patch', 'apply_patch', 'multiedit', 'notebook_edit', 'write_file', 'replace_file']);

function formatOpenCodeModel(model, effort) {
  if (!model || model === 'opencode-default') return '';
  if (effort && !model.includes('#')) return `${model}#${effort}`;
  return model;
}

function argumentsFor(model, effort, native, resumeConversationId = null) {
  const targetModel = formatOpenCodeModel(model, effort);
  return [
    'run',
    '--format', 'json',
    '--archived',
    ...(native ? ['--auto'] : []),
    ...(resumeConversationId ? ['--session', resumeConversationId] : []),
    ...(targetModel ? ['--model', targetModel] : []),
  ];
}

function opencodeConfigContent(native, readOnly) {
  if (!native) {
    return JSON.stringify({ permission: { '*': 'deny' }, share: 'disabled', autoupdate: false });
  }
  if (readOnly) {
    return JSON.stringify({
      permission: { '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow' },
      share: 'disabled',
      autoupdate: false,
    });
  }
  return JSON.stringify({
    permission: { '*': 'allow', webfetch: 'deny', websearch: 'deny', external_directory: 'deny' },
    share: 'disabled',
    autoupdate: false,
  });
}

function nativeProcessEnv(cwd, env, native, readOnly) {
  const next = {
    ...env,
    OPENCODE_CONFIG_CONTENT: opencodeConfigContent(native, readOnly),
    OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
  };
  if (native) {
    next.TEMP = path.join(cwd, '.taskflow-tmp');
    next.TMP = path.join(cwd, '.taskflow-tmp');
    next.TMPDIR = path.join(cwd, '.taskflow-tmp');
    if (process.platform === 'win32') {
      const extra = [
        next.SystemRoot && path.join(next.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
        next.ProgramFiles && path.join(next.ProgramFiles, 'PowerShell', '7'),
        next.ProgramFiles && path.join(next.ProgramFiles, 'Git', 'cmd'),
      ].filter(Boolean);
      if (extra.length) next.PATH = (next.PATH ? next.PATH + ';' : '') + extra.join(';');
    }
  }
  return next;
}

const TARGET_PATH_KEYS = ['filePath', 'file_path', 'path', 'target_file', 'TargetFile'];
const TERMINAL_TOOL_STATES = new Set(['completed', 'error', 'done']);

function extractToolName(row) {
  const part = row.part || {};
  return String(part.tool || part.name || row.tool || row.name || '').trim().toLowerCase();
}

function extractToolTargetPath(row) {
  const part = row.part || {};
  const input = part.state?.input || part.input || part.args || row.input || row.arguments;
  if (!input || typeof input !== 'object') return '';
  for (const key of TARGET_PATH_KEYS) {
    if (typeof input[key] === 'string' && input[key]) return input[key];
  }
  return '';
}

function toolExitCode(part, status) {
  const meta = part?.state?.metadata;
  if (Number.isInteger(meta?.exit)) return meta.exit;
  if (Number.isInteger(part?.state?.exitCode)) return part.state.exitCode;
  return status === 'error' ? 1 : 0;
}

function markToolSeen(row, seen) {
  const part = row.part || {};
  const callId = part.callID || part.id || row.id || '';
  const status = part.state?.status || row.status || 'completed';
  if (callId && !TERMINAL_TOOL_STATES.has(status)) return null;
  const dedupeKey = callId ? `${callId}:${status}` : '';
  if (dedupeKey && seen.has(dedupeKey)) return null;
  if (dedupeKey) seen.add(dedupeKey);
  return { part, status };
}

function reportTool(row, seen, onEvent, readOnly) {
  const active = markToolSeen(row, seen);
  if (!active) return;
  const name = extractToolName(row);
  if (COMMAND_TOOLS.has(name)) {
    const failed = active.status === 'error';
    onEvent?.({ type: 'commandExecution', status: failed ? 'failed' : 'completed', exitCode: toolExitCode(active.part, active.status) });
    if (readOnly) onEvent?.({ type: 'fileChange', changes: [] });
  } else if (WRITE_TOOLS.has(name)) {
    const target = extractToolTargetPath(row);
    onEvent?.({ type: 'fileChange', changes: target ? [{ path: target }] : [] });
  }
}

function accumulateUsage(acc, tokens) {
  if (!tokens || typeof tokens !== 'object') return;
  const add = (field, val) => {
    if (Number.isSafeInteger(val) && val >= 0) acc[field] = (acc[field] ?? 0) + val;
  };
  add('inputTokens', tokens.input);
  add('outputTokens', tokens.output);
  add('cachedInputTokens', tokens.cache?.read);
}

function validateOutput(output, state, native) {
  if (output.stopReason === 'timeout') {
    throw Object.assign(Error('OpenCode CLI 执行超时。'), { code: 'native_timeout' });
  }
  if (output.truncated) throw Error('OpenCode CLI 输出过长，已停止。');
  if (!output.terminationConfirmed || output.stopReason || output.exitCode !== 0 || state.error || !state.finished) {
    throw Error(state.error || 'OpenCode 未成功完成。请检查登录状态、所选模型、额度与 CLI 版本。');
  }
  if (!native && !state.text.trim()) {
    throw Error('OpenCode 未返回有效回复。');
  }
}

function extractSessionId(row) {
  const sid = row.sessionID || row.sessionId || row.part?.sessionID || row.part?.sessionId;
  return typeof sid === 'string' && sid ? sid : null;
}

function parseJsonLine(line) {
  try {
    const row = JSON.parse(line);
    return row && typeof row === 'object' ? row : null;
  } catch {
    return null;
  }
}

function eventStream({ native, readOnly = false, onChunk, onEvent }) {
  const decoder = new StringDecoder('utf8');
  const seen = new Set();
  const state = {
    text: '',
    error: '',
    finished: false,
    conversationId: null,
    usage: { inputTokens: null, outputTokens: null, cachedInputTokens: null },
  };
  let pending = '';
  let received = false;
  let invalid = false;
  let nativeViolation = false;

  function applyTextOrFinish(row) {
    if (row.type === 'text' && typeof row.part?.text === 'string' && row.part.text) {
      state.text += row.part.text;
      onChunk?.(row.part.text);
      return;
    }
    if (row.type === 'step_finish' && row.part) {
      accumulateUsage(state.usage, row.part.tokens);
      if (row.part.reason === 'stop' || native) state.finished = true;
    }
  }

  function applyRow(row) {
    const sid = extractSessionId(row);
    if (sid) state.conversationId = sid;
    if (row.type === 'error') {
      state.error = row.message || row.error?.message || 'OpenCode 返回错误。';
      return;
    }
    if (row.type === 'tool_use' || row.type === 'tool_call') {
      if (!native) { invalid = true; nativeViolation = true; }
      else reportTool(row, seen, onEvent, readOnly);
      return;
    }
    applyTextOrFinish(row);
  }

  function consume(line) {
    if (!line.trim()) return;
    const row = parseJsonLine(line);
    if (!row) { invalid = true; return; }
    applyRow(row);
  }

  function onStdout(chunk) {
    received = true;
    const lines = (pending + decoder.write(chunk)).split(/\r?\n/u);
    pending = lines.pop();
    for (const line of lines) consume(line);
  }

  function finish(output) {
    if (!received) onStdout(Buffer.from(output.stdout || ''));
    consume(pending + decoder.end());
    if (nativeViolation) throw new ManagedReplyError('cli_native_forbidden');
    if (invalid && !state.finished) throw Error('OpenCode 回执无效，无法确认执行情况。');
    validateOutput(output, state, native);
    return state;
  }

  return { onStdout, finish };
}

// One stdin prompt per isolated process. Only a successful terminal receipt
// authorizes the host to consume a reply or inspect candidate changes.
export async function runOpenCode({
  launch,
  cwd,
  env,
  model,
  reasoningEffort,
  prompt,
  signal,
  native = false,
  readOnly = false,
  resumeConversationId = null,
  timeoutMs = native ? 15 * 60 * 1000 : 10 * 60 * 1000,
  onChunk,
  onEvent,
  onUsage,
  run = runProcess,
}) {
  signal?.throwIfAborted();
  if (Buffer.byteLength(prompt) > 4 * 1024 * 1024) throw Error('当前请求超过本机 CLI 的输入范围。');
  const args = argumentsFor(model, normalizeEffort(reasoningEffort), native, resumeConversationId);
  const { onStdout, finish } = eventStream({ native, readOnly, onChunk, onEvent });
  const runEnv = nativeProcessEnv(cwd, env, native, readOnly);
  onUsage?.({ sent: true });
  const output = await run(launch.command, [...launch.prefix, ...args], {
    cwd,
    env: runEnv,
    input: prompt,
    signal,
    onStdout,
    timeoutMs,
    maxOutputBytes: (native ? 32 : 4) * 1024 * 1024,
  });
  signal?.throwIfAborted();
  const state = finish(output);
  onUsage?.({ usage: state.usage });
  return {
    text: state.text,
    usage: state.usage,
    model,
    ...(state.conversationId ? { conversationId: state.conversationId } : {}),
  };
}
