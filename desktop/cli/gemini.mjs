import { StringDecoder } from 'node:string_decoder';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../../lib/runtime/managed-process.mjs';
import { ManagedReplyError } from '../../lib/core/managed-reply.mjs';

const COMMAND_TOOLS = new Set(['run_shell_command', 'shell', 'bash', 'run_command']);
const WRITE_TOOLS = new Set(['write_file', 'replace', 'edit_file', 'edit', 'write']);
const TARGET_PATH_KEYS = ['file_path', 'filePath', 'path', 'target_file'];

/**
 * Generate a strict Gemini CLI admin policy TOML stored OUTSIDE the agent-writable
 * workspace so candidate code can never tamper with tool permissions (Q3.3).
 * Higher `priority` wins; default rule is deny-all.
 * @param {{ native: boolean, readOnly: boolean }} mode
 */
export function buildGeminiAdminPolicyToml({ native, readOnly }) {
  if (!native) {
    return '[[rule]]\ntoolName = "*"\npriority = 999\ndecision = "deny"\n';
  }
  if (readOnly) {
    return [
      '[[rule]]',
      'toolName = "*"',
      'priority = 100',
      'decision = "deny"',
      '',
      '[[rule]]',
      'toolName = "read_file"',
      'priority = 500',
      'decision = "allow"',
      '',
      '[[rule]]',
      'toolName = "list_directory"',
      'priority = 500',
      'decision = "allow"',
      '',
      '[[rule]]',
      'toolName = "glob"',
      'priority = 500',
      'decision = "allow"',
      '',
      '[[rule]]',
      'toolName = "search_file_content"',
      'priority = 500',
      'decision = "allow"',
      '',
      '[[rule]]',
      'toolName = "run_shell_command"',
      'priority = 999',
      'decision = "deny"',
      '',
      '[[rule]]',
      'toolName = "write_file"',
      'priority = 999',
      'decision = "deny"',
      '',
      '[[rule]]',
      'toolName = "replace"',
      'priority = 999',
      'decision = "deny"',
      '',
    ].join('\n');
  }
  return [
    '[[rule]]',
    'toolName = "*"',
    'priority = 100',
    'decision = "deny"',
    '',
    '[[rule]]',
    'toolName = "read_file"',
    'priority = 500',
    'decision = "allow"',
    '',
    '[[rule]]',
    'toolName = "list_directory"',
    'priority = 500',
    'decision = "allow"',
    '',
    '[[rule]]',
    'toolName = "glob"',
    'priority = 500',
    'decision = "allow"',
    '',
    '[[rule]]',
    'toolName = "search_file_content"',
    'priority = 500',
    'decision = "allow"',
    '',
    '[[rule]]',
    'toolName = "write_file"',
    'priority = 500',
    'decision = "allow"',
    '',
    '[[rule]]',
    'toolName = "replace"',
    'priority = 500',
    'decision = "allow"',
    '',
    '[[rule]]',
    'toolName = "run_shell_command"',
    'priority = 500',
    'decision = "allow"',
    '',
    '[[rule]]',
    'toolName = "web_fetch"',
    'priority = 999',
    'decision = "deny"',
    '',
    '[[rule]]',
    'toolName = "google_web_search"',
    'priority = 999',
    'decision = "deny"',
    '',
  ].join('\n');
}

function geminiArguments({ model, policyPath, native, resumeConversationId, allowResumeIndex }) {
  const args = [
    '--prompt', 'Respond to the complete task supplied on stdin.',
    '--admin-policy', policyPath,
    '--output-format', 'stream-json',
  ];
  if (native && resumeConversationId && (allowResumeIndex || resumeConversationId === 'latest' || /^\d+$/u.test(String(resumeConversationId)))) {
    args.push('--resume', String(resumeConversationId));
  }
  if (model && model !== 'gemini-default') {
    args.push('--model', model);
  }
  return args;
}

function geminiProcessEnv(cwd, env, native) {
  const next = { ...env };
  if (native) {
    next.TEMP = path.join(cwd, '.taskflow-tmp');
    next.TMP = path.join(cwd, '.taskflow-tmp');
    next.TMPDIR = path.join(cwd, '.taskflow-tmp');
  }
  return next;
}

function extractTargetPath(argsObj) {
  if (!argsObj || typeof argsObj !== 'object') return '';
  for (const key of TARGET_PATH_KEYS) {
    if (typeof argsObj[key] === 'string' && argsObj[key]) return argsObj[key];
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

function extractUsageFromStats(usage, stats) {
  if (!stats || typeof stats !== 'object') return;
  if (stats.models && typeof stats.models === 'object') {
    for (const modelStat of Object.values(stats.models)) {
      const t = modelStat?.tokens;
      if (!t) continue;
      addInt(usage, 'inputTokens', t.prompt ?? t.input);
      addInt(usage, 'outputTokens', t.candidates ?? t.output);
      addInt(usage, 'cachedInputTokens', t.cached);
    }
    return;
  }
  addInt(usage, 'inputTokens', stats.input_tokens ?? stats.prompt_tokens);
  addInt(usage, 'outputTokens', stats.output_tokens ?? stats.completion_tokens);
  addInt(usage, 'cachedInputTokens', stats.cached);
}

function reportGeminiTool(row, readOnly, onEvent) {
  const name = String(row.tool_name || row.name || '').trim().toLowerCase();
  if (COMMAND_TOOLS.has(name)) {
    onEvent?.({ type: 'commandExecution', status: 'completed', exitCode: 0 });
    if (readOnly) onEvent?.({ type: 'fileChange', changes: [] });
  } else if (WRITE_TOOLS.has(name)) {
    const target = extractTargetPath(row.parameters || row.args || row.input);
    onEvent?.({ type: 'fileChange', changes: target ? [{ path: target }] : [] });
  }
}

function handleGeminiMessageRow(row, state, onChunk) {
  if (row.role === 'user') return;
  const piece = typeof row.content === 'string' ? row.content : typeof row.text === 'string' ? row.text : '';
  if (!piece) return;
  state.streamedText += piece;
  onChunk?.(piece);
}

function handleGeminiResultRow(row, state) {
  if (row.status && row.status !== 'success') {
    state.error = String(row.error || 'Gemini CLI 未成功完成。');
    return;
  }
  if (typeof row.response === 'string' && row.response) state.text = row.response;
  extractUsageFromStats(state.usage, row.stats);
  state.finished = true;
}

function assertGeminiOutputOk(output, state, native, flags) {
  if (flags.nativeViolation) throw new ManagedReplyError('cli_native_forbidden');
  if (output.stopReason === 'timeout') {
    throw Object.assign(new Error('Gemini CLI 执行超时。'), { code: 'native_timeout' });
  }
  if (output.truncated) throw new Error('Gemini CLI 输出过长，已停止。');
  if (flags.invalid && !state.finished) throw new Error('Gemini CLI 回执无效，无法确认执行情况。');
  const failed = !output.terminationConfirmed || output.stopReason || output.exitCode !== 0 || state.error || !state.finished;
  if (failed) throw new Error(state.error || 'Gemini CLI 未成功完成。请检查登录状态、所选模型与 CLI 版本。');
  const finalText = state.text || state.streamedText;
  if (!native && !finalText.trim()) throw new Error('Gemini CLI 未返回有效回复。');
  return finalText;
}

function createGeminiStream({ native, readOnly, onChunk, onEvent }) {
  const decoder = new StringDecoder('utf8');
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

  function extractGeminiError(row) {
    return String(row.message || row.error?.message || row.error || 'Gemini CLI 返回错误。');
  }

  function applyRow(row) {
    if (typeof row.session_id === 'string' && row.session_id) state.conversationId = row.session_id;
    const type = row.type;
    if (type === 'error' || row.error) {
      state.error = extractGeminiError(row);
      return;
    }
    if (type === 'tool_use' || type === 'tool_call') {
      if (!native) nativeViolation = true;
      else reportGeminiTool(row, readOnly, onEvent);
      return;
    }
    if (type === 'message' || type === 'text') handleGeminiMessageRow(row, state, onChunk);
    else if (type === 'result' || type === 'done') handleGeminiResultRow(row, state);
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

  function finish(output) {
    if (!received) onStdout(Buffer.from(output.stdout || ''));
    consume(pending + decoder.end());
    const text = assertGeminiOutputOk(output, state, native, { nativeViolation, invalid });
    return { ...state, text };
  }

  return { onStdout, finish };
}

/**
 * First-class native & read-only Gemini CLI adapter (C02, C05, Q3.3).
 * Places the admin policy TOML outside the agent-writable workspace and uses fixed
 * prompt guidance + stdin body for Windows CLI quoting safety.
 * @param {any} options
 */
export async function runGemini({
  launch,
  cwd,
  env,
  model,
  prompt,
  signal,
  native = false,
  readOnly = false,
  resumeConversationId = null,
  allowResumeIndex = false,
  timeoutMs = native ? 15 * 60 * 1000 : 10 * 60 * 1000,
  onChunk,
  onEvent,
  onUsage,
  run = runProcess,
}) {
  signal?.throwIfAborted();
  if (Buffer.byteLength(prompt) > 4 * 1024 * 1024) throw new Error('当前请求超过本机 CLI 的输入范围。');
  const policyDir = await mkdtemp(path.join(os.tmpdir(), 'tf-gemini-policy-'));
  const policyPath = path.join(policyDir, 'taskflow-admin-policy.toml');
  try {
    await writeFile(policyPath, buildGeminiAdminPolicyToml({ native, readOnly }), { flag: 'wx' });
    const args = geminiArguments({ model, policyPath, native, resumeConversationId, allowResumeIndex });
    const { onStdout, finish } = createGeminiStream({ native, readOnly, onChunk, onEvent });
    const runEnv = geminiProcessEnv(cwd, env, native);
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
  } finally {
    await rm(policyDir, { recursive: true, force: true }).catch(() => {});
  }
}
