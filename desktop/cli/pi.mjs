import { StringDecoder } from 'node:string_decoder';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runProcess } from '../../lib/runtime/managed-process.mjs';
import { normalizeEffort } from './discovery-meta.mjs';
import { splitProviderAndModel } from './model.mjs';
import { ManagedReplyError } from '../../lib/core/managed-reply.mjs';

const COMMAND_TOOLS = new Set(['bash', 'shell', 'run_command', 'command']);
const WRITE_TOOLS = new Set(['edit', 'write', 'patch', 'apply_patch', 'write_file', 'replace_file']);
const TARGET_PATH_KEYS = ['path', 'filePath', 'file_path', 'target_file'];

function piModelArgs(model) {
  if (!model || model === 'pi-default') return [];
  const { provider, modelId } = splitProviderAndModel(model);
  return provider ? ['--provider', provider, '--model', modelId] : ['--model', modelId];
}

function isSafeExternalSessionPath(sessionFile, cwd) {
  if (!sessionFile || typeof sessionFile !== 'string' || !path.isAbsolute(sessionFile)) return false;
  const rel = path.relative(path.resolve(cwd), path.resolve(sessionFile));
  return rel.startsWith('..') || path.isAbsolute(rel);
}

async function resolveSessionFile({ cwd, native, persistThread, resumeConversationId, sessionStoreDir }) {
  if (!native || (!persistThread && !resumeConversationId)) return null;
  if (resumeConversationId && isSafeExternalSessionPath(resumeConversationId, cwd)) {
    return path.resolve(resumeConversationId);
  }
  const baseDir = sessionStoreDir && isSafeExternalSessionPath(sessionStoreDir, cwd)
    ? path.resolve(sessionStoreDir)
    : path.join(os.tmpdir(), 'taskflow-pi-sessions');
  await mkdir(baseDir, { recursive: true });
  return path.join(baseDir, `pi-seat-${randomUUID().slice(0, 12)}.jsonl`);
}

function piArguments({ model, reasoningEffort, native, readOnly, sessionFile }) {
  const args = [
    '-p',
    '--mode', 'json',
    '--no-extensions',
    '--no-context-files',
    '--no-skills',
    '--no-prompt-templates',
  ];
  if (!native) {
    args.push('--no-tools', '--no-session');
  } else {
    args.push('--tools', readOnly ? 'read,grep,find,ls' : 'read,bash,edit,write,grep,find,ls');
    if (sessionFile) args.push('--session', sessionFile);
    else args.push('--no-session');
  }
  args.push(...piModelArgs(model));
  const effort = normalizeEffort(reasoningEffort);
  if (effort && ['low', 'medium', 'high'].includes(effort)) {
    args.push('--thinking', effort);
  }
  return args;
}

function piProcessEnv(cwd, env, native) {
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

function reportPiTool(row, readOnly, onEvent) {
  const name = String(row.toolName || row.tool || row.name || '').trim().toLowerCase();
  if (COMMAND_TOOLS.has(name)) {
    onEvent?.({ type: 'commandExecution', status: 'completed', exitCode: 0 });
    if (readOnly) onEvent?.({ type: 'fileChange', changes: [] });
  } else if (WRITE_TOOLS.has(name)) {
    const target = extractTargetPath(row.args || row.input);
    onEvent?.({ type: 'fileChange', changes: target ? [{ path: target }] : [] });
  }
}

function handlePiAgentEnd(row, native, state) {
  const last = Array.isArray(row.messages) ? row.messages.findLast(m => m?.role === 'assistant') : null;
  if (!last || last.stopReason !== 'stop' || !Array.isArray(last.content)) {
    state.error = 'Pi CLI 未正常结束或缺少完整回复。';
    return false;
  }
  if (!native && last.content.some(block => block?.type === 'toolCall')) return true;
  state.text = last.content.filter(p => p?.type === 'text').map(p => p.text).join('');
  addInt(state.usage, 'inputTokens', last.usage?.input);
  addInt(state.usage, 'outputTokens', last.usage?.output);
  addInt(state.usage, 'cachedInputTokens', last.usage?.cacheRead);
  state.finished = true;
  return false;
}

function assertPiOutputOk(output, state, native, flags) {
  if (flags.nativeViolation) throw new ManagedReplyError('cli_native_forbidden');
  if (output.stopReason === 'timeout') {
    throw Object.assign(new Error('Pi CLI 执行超时。'), { code: 'native_timeout' });
  }
  if (output.truncated) throw new Error('Pi CLI 输出过长，已停止。');
  if (flags.invalid && !state.finished) throw new Error('Pi 回执无效，无法确认执行情况。');
  const failed = !output.terminationConfirmed || output.stopReason || output.exitCode !== 0 || state.error || !state.finished;
  if (failed) throw new Error(state.error || 'Pi CLI 未成功完成。请检查登录状态、所选模型与 CLI 版本。');
  const finalText = state.text || state.streamedText;
  if (!native && !finalText.trim()) throw new Error('Pi CLI 未返回有效回复。');
  return finalText;
}

function createPiStream({ native, readOnly, onChunk, onEvent }) {
  const decoder = new StringDecoder('utf8');
  const state = {
    text: '',
    streamedText: '',
    error: '',
    finished: false,
    usage: { inputTokens: null, outputTokens: null, cachedInputTokens: null },
  };
  let pending = '';
  let received = false;
  let invalid = false;
  let nativeViolation = false;

  function applyRow(row) {
    if (row.type === 'error') {
      state.error = String(row.message || row.error?.message || 'Pi CLI 返回错误。');
    } else if (row.type === 'tool_execution_start') {
      if (!native) nativeViolation = true;
      else reportPiTool(row, readOnly, onEvent);
    } else if (row.type === 'message_update' && typeof row.delta === 'string' && row.delta) {
      state.streamedText += row.delta;
      onChunk?.(row.delta);
    } else if (row.type === 'agent_end') {
      if (handlePiAgentEnd(row, native, state)) nativeViolation = true;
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

  function finish(output) {
    if (!received) onStdout(Buffer.from(output.stdout || ''));
    consume(pending + decoder.end());
    const text = assertPiOutputOk(output, state, native, { nativeViolation, invalid });
    return { ...state, text };
  }

  return { onStdout, finish };
}

/**
 * First-class native & read-only Pi CLI adapter (C02, C05, Q3.2).
 * Always enforces `--no-context-files --no-extensions --no-skills --no-prompt-templates`
 * and stores resumable session files OUTSIDE the agent-writable workspace.
 * @param {any} options
 */
export async function runPi(options) {
  const { launch, cwd, env, model, reasoningEffort, prompt, signal, onChunk, onEvent, onUsage } = options;
  const native = Boolean(options.native);
  const readOnly = Boolean(options.readOnly);
  const run = options.run || runProcess;
  const timeoutMs = options.timeoutMs ?? (native ? 15 * 60 * 1000 : 10 * 60 * 1000);
  signal?.throwIfAborted();
  if (Buffer.byteLength(prompt) > 4 * 1024 * 1024) throw new Error('当前请求超过本机 CLI 的输入范围。');
  const sessionFile = await resolveSessionFile({
    cwd, native, persistThread: Boolean(options.persistThread),
    resumeConversationId: options.resumeConversationId ?? null, sessionStoreDir: options.sessionStoreDir ?? null,
  });
  const args = piArguments({ model, reasoningEffort, native, readOnly, sessionFile });
  const { onStdout, finish } = createPiStream({ native, readOnly, onChunk, onEvent });
  onUsage?.({ sent: true });
  const output = await run(launch.command, [...launch.prefix, ...args], {
    cwd, env: piProcessEnv(cwd, env, native), input: prompt, signal, onStdout, timeoutMs,
    maxOutputBytes: (native ? 32 : 4) * 1024 * 1024,
  });
  signal?.throwIfAborted();
  const state = finish(output);
  onUsage?.({ usage: state.usage });
  return {
    text: state.text, usage: state.usage, model, isolationLevel: 'projected_dir_cli_policy',
    ...(sessionFile ? { conversationId: sessionFile } : {}),
  };
}
