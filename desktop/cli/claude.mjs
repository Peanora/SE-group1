import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import { runProcess } from '../../lib/runtime/managed-process.mjs';
import { normalizeEffort } from './discovery-meta.mjs';
import { ManagedReplyError } from '../../lib/core/managed-reply.mjs';

const COMMAND_TOOLS = new Set(['bash', 'shell', 'run_command', 'terminal']);
const WRITE_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'write_file', 'replace_file']);
const TARGET_PATH_KEYS = ['file_path', 'filePath', 'path', 'target_file', 'notebook_path'];

function claudeArguments({ model, reasoningEffort, native, readOnly, resumeConversationId, persistThread }) {
  const args = [
    '--print',
    '--output-format', 'stream-json',
    '--verbose',
    '--disable-slash-commands',
    '--strict-mcp-config',
    '--mcp-config', '{"mcpServers":{}}',
    '--settings', '{"disableAllHooks":true}',
  ];

  if (!native) {
    args.push('--tools', '', '--no-session-persistence');
  } else if (readOnly) {
    args.push(
      '--tools', 'Read,Glob,Grep',
      '--permission-mode', 'plan',
      '--disallowedTools', 'Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch',
    );
    if (!persistThread && !resumeConversationId) args.push('--no-session-persistence');
  } else {
    args.push(
      '--tools', 'Read,Edit,Write,Glob,Grep,Bash',
      '--permission-mode', 'acceptEdits',
      '--disallowedTools', 'WebFetch,WebSearch',
    );
    if (!persistThread && !resumeConversationId) args.push('--no-session-persistence');
  }

  if (native && resumeConversationId) {
    args.push('--resume', String(resumeConversationId));
  }
  if (model && model !== 'claude-default') {
    args.push('--model', model);
  }
  const effort = normalizeEffort(reasoningEffort);
  if (effort && ['low', 'medium', 'high', 'max'].includes(effort)) {
    args.push('--effort', effort);
  }
  return args;
}

function claudeProcessEnv(cwd, env, native) {
  const next = {
    ...env,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  if (native) {
    next.TEMP = path.join(cwd, '.taskflow-tmp');
    next.TMP = path.join(cwd, '.taskflow-tmp');
    next.TMPDIR = path.join(cwd, '.taskflow-tmp');
  }
  return next;
}

function extractTargetPath(input) {
  if (!input || typeof input !== 'object') return '';
  for (const key of TARGET_PATH_KEYS) {
    if (typeof input[key] === 'string' && input[key]) return input[key];
  }
  return '';
}

function parseJsonLine(line) {
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function addInt(target, field, value) {
  if (Number.isSafeInteger(value) && value >= 0) {
    target[field] = (target[field] ?? 0) + value;
  }
}

function reportClaudeToolUse(block, { seenTools, readOnly, onEvent }) {
  const callId = String(block.id || '');
  if (callId && seenTools.has(callId)) return;
  if (callId) seenTools.add(callId);
  const name = String(block.name || '').trim().toLowerCase();
  if (COMMAND_TOOLS.has(name)) {
    onEvent?.({ type: 'commandExecution', status: 'completed', exitCode: 0 });
    if (readOnly) onEvent?.({ type: 'fileChange', changes: [] });
  } else if (WRITE_TOOLS.has(name)) {
    const target = extractTargetPath(block.input);
    onEvent?.({ type: 'fileChange', changes: target ? [{ path: target }] : [] });
  }
}

function handleAssistantBlocks(row, ctx) {
  const blocks = row.message?.content;
  if (!Array.isArray(blocks)) return { violation: false };
  let violation = false;
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
      ctx.state.streamedText += block.text;
      ctx.onChunk?.(block.text);
    } else if (block?.type === 'tool_use') {
      if (!ctx.native) violation = true;
      else reportClaudeToolUse(block, ctx);
    }
  }
  return { violation };
}

function createClaudeStream({ native, readOnly, onChunk, onEvent }) {
  const decoder = new StringDecoder('utf8');
  const seenTools = new Set();
  const state = {
    text: '',
    streamedText: '',
    error: '',
    finished: false,
    conversationId: null,
    usage: { inputTokens: null, outputTokens: null, cachedInputTokens: null },
  };
  let pending = '';
  let received = false;
  let invalid = false;
  let nativeViolation = false;

  function applyRow(row) {
    if (typeof row.session_id === 'string' && row.session_id) {
      state.conversationId = row.session_id;
    }
    if (row.type === 'assistant') {
      const { violation } = handleAssistantBlocks(row, { native, readOnly, seenTools, onEvent, onChunk, state });
      if (violation) nativeViolation = true;
      return;
    }
    if (row.type === 'result') {
      if (row.is_error || row.subtype !== 'success' || row.stop_reason === 'max_tokens') {
        state.error = String(row.error || row.result || 'Claude Code 执行未成功完成。');
        return;
      }
      state.finished = true;
      if (typeof row.result === 'string' && row.result) {
        state.text = row.result;
      }
      if (row.usage && typeof row.usage === 'object') {
        addInt(state.usage, 'inputTokens', row.usage.input_tokens);
        addInt(state.usage, 'outputTokens', row.usage.output_tokens);
        addInt(state.usage, 'cachedInputTokens', row.usage.cache_read_input_tokens);
      }
    }
  }

  function consume(line) {
    if (!line.trim()) return;
    const row = parseJsonLine(line);
    if (!row) {
      invalid = true;
      return;
    }
    applyRow(row);
  }

  function onStdout(chunk) {
    received = true;
    const lines = (pending + decoder.write(chunk)).split(/\r?\n/u);
    pending = lines.pop();
    for (const line of lines) consume(line);
  }

function assertClaudeOutputOk(output, state, native, flags) {
  if (flags.nativeViolation) throw new ManagedReplyError('cli_native_forbidden');
  if (output.stopReason === 'timeout') {
    throw Object.assign(new Error('Claude Code CLI 执行超时。'), { code: 'native_timeout' });
  }
  if (output.truncated) throw new Error('Claude Code CLI 输出过长，已停止。');
  if (flags.invalid && !state.finished) throw new Error('Claude Code 回执无效，无法确认执行情况。');
  const failed = !output.terminationConfirmed || output.stopReason || output.exitCode !== 0 || state.error || !state.finished;
  if (failed) throw new Error(state.error || 'Claude Code 未成功完成。请检查登录状态、所选模型、额度与 CLI 版本。');
  const finalText = state.text || state.streamedText;
  if (!native && !finalText.trim()) throw new Error('Claude Code 未返回有效回复。');
  return finalText;
}

  function finish(output) {
    if (!received) onStdout(Buffer.from(output.stdout || ''));
    consume(pending + decoder.end());
    const text = assertClaudeOutputOk(output, state, native, { nativeViolation, invalid });
    return { ...state, text };
  }

  return { onStdout, finish };
}

/**
 * First-class native & read-only Claude Code CLI adapter (C02, C05, Q3.1).
 * Uses `--tools` hard allowlist (NOT `--allowedTools` alone), disables hooks/slash-commands/MCP,
 * and requires a terminal `result` event before accepting changes.
 * @param {any} options
 */
export async function runClaude({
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
  persistThread = false,
  timeoutMs = native ? 15 * 60 * 1000 : 10 * 60 * 1000,
  onChunk,
  onEvent,
  onUsage,
  run = runProcess,
}) {
  signal?.throwIfAborted();
  if (Buffer.byteLength(prompt) > 4 * 1024 * 1024) throw new Error('当前请求超过本机 CLI 的输入范围。');
  const args = claudeArguments({ model, reasoningEffort, native, readOnly, resumeConversationId, persistThread });
  const { onStdout, finish } = createClaudeStream({ native, readOnly, onChunk, onEvent });
  const runEnv = claudeProcessEnv(cwd, env, native);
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
    isolationLevel: 'projected_dir_cli_policy',
    ...(state.conversationId ? { conversationId: state.conversationId } : {}),
  };
}
