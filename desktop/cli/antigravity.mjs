import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runProcess } from '../../lib/runtime/managed-process.mjs';
import { detectLocalBlender } from '../../lib/runtime/blender-asset-pipeline.mjs';
import { normalizeEffort } from './discovery-meta.mjs';
import { ManagedReplyError } from '../../lib/core/managed-reply.mjs';

const MODEL_EFFORT_SUFFIX_RE = /-(?:none|low|medium|high|xhigh|max)$/iu;

function shouldPassEffort(model, effort) {
  if (!effort) return false;
  return !(typeof model === 'string' && MODEL_EFFORT_SUFFIX_RE.test(model.trim()));
}

const MANAGED_DENY_TOOLS = [
  'command(*)', 'read_file(*)', 'write_file(*)', 'edit_file(*)',
  'view_file(*)', 'list_dir(*)', 'find_by_name(*)', 'grep_search(*)',
  'write_to_file(*)', 'replace_file_content(*)', 'multi_replace_file_content(*)', 'sed_file(*)',
  'run_command(*)', 'command_status(*)', 'send_command_input(*)',
];
const READONLY_DENY_TOOLS = [
  'command(*)', 'write_file(*)', 'edit_file(*)',
  'write_to_file(*)', 'replace_file_content(*)', 'multi_replace_file_content(*)', 'sed_file(*)',
  'run_command(*)', 'command_status(*)', 'send_command_input(*)',
];
const EXTERNAL_WRITE_DENY_TOOLS = [
  'write_file', 'edit_file', 'write_to_file',
  'replace_file_content', 'multi_replace_file_content', 'sed_file',
];

function normalizeExternalDirs(dirs) {
  if (!Array.isArray(dirs)) return [];
  return [...new Set(dirs.map(dir => String(dir || '').trim()).filter(Boolean).map(dir => path.resolve(dir)))];
}

function externalWriteDenyRules(dirs) {
  const rules = [];
  for (const dir of dirs) {
    const posix = dir.replace(/\\/gu, '/').replace(/\/+$/u, '');
    const win = dir.replace(/\//gu, '\\').replace(/\\+$/u, '');
    for (const tool of EXTERNAL_WRITE_DENY_TOOLS) {
      rules.push(`${tool}(${posix}/**)`);
      if (win !== posix) rules.push(`${tool}(${win}\\**)`);
    }
  }
  return rules;
}

function argumentsFor(model, effort, native, readOnly = false, resumeConversationId = null, readOnlyExternalDirs = []) {
  const extDirs = native ? normalizeExternalDirs(readOnlyExternalDirs) : [];
  const deny = ['mcp(*)', 'read_url(*)', 'execute_url(*)'];
  if (!native) deny.push(...MANAGED_DENY_TOOLS);
  else if (readOnly) deny.push(...READONLY_DENY_TOOLS);
  else if (extDirs.length) deny.push(...externalWriteDenyRules(extDirs));
  const settings = {
    agentMode: native ? 'accept-edits' : '',
    toolPermission: native ? 'proceed-in-sandbox' : 'strict',
    allowNonWorkspaceAccess: false,
    permissions: { allow: [], ask: [], deny },
  };
  return [
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
    '--settings', JSON.stringify(settings),
    ...(native ? ['--mode', 'accept-edits', '--sandbox'] : []),
    ...extDirs.flatMap(dir => ['--add-dir', dir]),
    ...(resumeConversationId ? ['--resume', resumeConversationId] : []),
    ...(model && model !== 'agy-default' ? ['--model', model] : []),
    ...(shouldPassEffort(model, effort) ? ['--effort', effort] : []),
  ];
}

const WRITE_TOOLS = new Set([
  'write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file',
]);

function toolTargetPath(step) {
  const params = step.tool_info?.parameters;
  return params?.Path ?? params?.path ?? params?.TargetFile ?? params?.target_file;
}

function reportTool(step, seen, onEvent, readOnly = false) {
  if (step.state !== 'DONE' || seen.has(step.step_index)) return false;
  const name = step.tool_name || step.tool_info?.name;
  let wrote = false;
  if (name === 'run_command') {
    onEvent?.({ type: 'commandExecution' });
    if (readOnly) onEvent?.({ type: 'fileChange', changes: [] });
  } else if (WRITE_TOOLS.has(name)) {
    wrote = true;
    onEvent?.({ type: 'fileChange', changes: [{ path: toolTargetPath(step) }] });
  }
  seen.add(step.step_index);
  return wrote;
}

const TRANSIENT_STARTUP_ERROR_RE = /Eligibility check failed|is not recognized as a known model|EOF|ECONNRESET|ETIMEDOUT|connection reset|TLS handshake|502|503|504|temporarily unavailable/iu;

function isRetryableStartupFailure(output, result) {
  if (!output || output.stopReason === 'timeout' || output.truncated) return false;
  const zeroWork = !result || (Number(result.num_turns || 0) === 0 && Number(result.usage?.input_tokens || 0) === 0 && Number(result.usage?.output_tokens || 0) === 0);
  if (!zeroWork) return false;
  const detail = [result?.error, output.stderr].filter(Boolean).join(' ');
  return TRANSIENT_STARTUP_ERROR_RE.test(detail);
}

function formatFailureDetail(output, result) {
  return [
    result?.error,
    result?.status && result.status !== 'SUCCESS' ? `status=${result.status}` : '',
    output.exitCode !== 0 ? `exit=${output.exitCode}` : '',
    output.stderr ? String(output.stderr).trim().slice(0, 200) : '',
  ].filter(Boolean).join(' | ');
}

function hasValidResponse(result, native) {
  if (native) return result?.response == null || typeof result.response === 'string';
  return typeof result?.response === 'string' && result.response.trim().length > 0;
}

function validateOutput(output, result, native) {
  if (output.stopReason === 'timeout') throw Object.assign(Error('Antigravity CLI 执行超时。'), { code: 'native_timeout' });
  if (output.truncated) throw Error('Antigravity CLI 输出过长，已停止。');
  const failed = !output.terminationConfirmed || output.stopReason || output.exitCode !== 0
    || result?.status !== 'SUCCESS' || result.error || !hasValidResponse(result, native);
  if (!failed) return;
  const detail = formatFailureDetail(output, result);
  const err = Error(detail
    ? `Antigravity 未成功完成（${detail}）。请先启动 agy 登录，检查所选模型、额度与 CLI 版本。`
    : 'Antigravity 未成功完成。请先启动 agy 登录，检查所选模型、额度与 CLI 版本。');
  if (isRetryableStartupFailure(output, result)) err.retryableStartup = true;
  throw err;
}

function validInitRow(row, native) {
  return row.event === 'init' && row.init?.permission_mode === (native ? 'proceed-in-sandbox' : 'strict');
}

function stepResponseText(step) {
  if (typeof step?.text_delta === 'string' && step.text_delta) return step.text_delta;
  return typeof step?.text === 'string' && step.text ? step.text : '';
}

function isEmptyAgyReply(text) {
  const trimmed = String(text || '').trim();
  return !trimmed || /^\[\s*\]$/u.test(trimmed);
}

function emptyReplyError(output) {
  const permMatch = String(output?.stderr || '').match(/required the "([^"]+)" permission/iu);
  const permNote = permMatch ? `（无头权限被拒：${permMatch[1]}）` : '';
  return Object.assign(Error(`Antigravity CLI 提前返回空响应（无文件变更${permNote}），准备自动重试。`), { retryableStartup: true });
}

function eventStream({ native, readOnly = false, onChunk, onEvent }) {
  const decoder = new StringDecoder('utf8');
  const seen = new Set();
  let pending = '', streamed = false, streamedText = '', received = false, result, invalid = false;
  let nativeViolation = false, wroteFiles = false, conversationId = null;
  function consumeStep(step) {
    if (step?.step_type === 'tool' || step?.tool_name || step?.tool_info) {
      if (!native) { invalid = true; nativeViolation = true; }
      else if (reportTool(step, seen, onEvent, readOnly)) wroteFiles = true;
    } else if (step?.step_type === 'agent_response') {
      const chunk = stepResponseText(step);
      if (chunk) {
        streamed = true;
        streamedText += chunk;
        onChunk?.(chunk);
      }
    }
  }
  function consume(line) {
    if (!line.trim()) return;
    let row;
    try { row = JSON.parse(line); } catch { invalid = true; return; }
    if (typeof row?.conversation_id === 'string' && row.conversation_id) conversationId = row.conversation_id;
    if (invalid || result || !row || row.event === 'error') { invalid = true; return; }
    if (row.event === 'result') result = row.result;
    else if (row.event === 'step_update') consumeStep(row.step_update);
    else if (!validInitRow(row, native)) invalid = true;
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
    if (invalid) throw Error('Antigravity 回执无效，无法确认执行情况。');
    validateOutput(output, result, native);
    const rawResponse = typeof result.response === 'string' ? result.response : '';
    const finalText = isEmptyAgyReply(rawResponse) ? streamedText : rawResponse;
    if (isEmptyAgyReply(finalText) && !wroteFiles) throw emptyReplyError(output);
    if (!streamed && finalText) onChunk?.(finalText);
    return { result: { ...result, response: finalText }, conversationId: conversationId || result.conversation_id || null };
  }
  return { onStdout, finish };
}

function nativeProcessEnv(cwd, env) {
  const next = {
    ...env,
    TEMP: path.join(cwd, '.taskflow-tmp'),
    TMP: path.join(cwd, '.taskflow-tmp'),
    TMPDIR: path.join(cwd, '.taskflow-tmp'),
  };
  if (process.platform === 'win32') {
    next.PATH += ';' + [path.join(next.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
      path.join(next.ProgramFiles, 'PowerShell', '7'), path.join(next.ProgramFiles, 'Git', 'cmd')].join(';');
  }
  const blender = detectLocalBlender();
  if (blender.found && blender.path) {
    next.BLENDER_PATH = blender.path;
    next.PATH = `${next.PATH || ''}${path.delimiter}${path.dirname(blender.path)}`;
  }
  return next;
}

function formatAntigravityUsage(result) {
  return {
    inputTokens: result.usage?.input_tokens,
    outputTokens: result.usage?.output_tokens,
    cachedInputTokens: result.usage?.cache_read_tokens,
  };
}

const EPHEMERAL_SNAPSHOT_RE = /^tf-(?:native|read)-/u;
const conversationCwds = new Map();

function resolveResumeConversationId(resumeConversationId, cwd, native) {
  if (!resumeConversationId) return null;
  if (!native) return resumeConversationId;
  const resolvedCwd = path.resolve(cwd || process.cwd());
  if (EPHEMERAL_SNAPSHOT_RE.test(path.basename(resolvedCwd))) return null;
  const recorded = conversationCwds.get(resumeConversationId);
  if (recorded && recorded !== resolvedCwd) return null;
  return resumeConversationId;
}

function recordConversationCwd(conversationId, cwd, native) {
  if (!native || !conversationId) return;
  if (conversationCwds.size >= 256) conversationCwds.delete(conversationCwds.keys().next().value);
  conversationCwds.set(conversationId, path.resolve(cwd || process.cwd()));
}

function stripResumeArg(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--resume') { i += 1; continue; }
    out.push(args[i]);
  }
  return out;
}

// One stdin message per isolated process. Only a successful terminal receipt
// authorizes the host to consume a reply or inspect the candidate changes.
async function executeAntigravityWithStartupRetry({ launch, args, cwd, runEnv, input, signal, timeoutMs, native, readOnly, onChunk, onEvent, onUsage, run }) {
  const maxBytes = (native ? 32 : 4) * 1024 * 1024;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    signal?.throwIfAborted();
    const { onStdout, finish } = eventStream({ native, readOnly, onChunk, onEvent });
    if (attempt === 1) onUsage?.({ sent: true });
    const attemptArgs = attempt === 1 ? args : stripResumeArg(args);
    const output = await run(launch.command, [...launch.prefix, ...attemptArgs], {
      cwd, env: runEnv, input, signal, onStdout, timeoutMs, maxOutputBytes: maxBytes,
    });
    signal?.throwIfAborted();
    try {
      return finish(output);
    } catch (err) {
      if (!err?.retryableStartup || attempt >= 3) throw err;
      await delay(attempt * 1500, undefined, { signal });
    }
  }
  throw Error('Antigravity 未成功完成。请先启动 agy 登录，检查所选模型、额度与 CLI 版本。');
}

export async function runAntigravity({
  launch, cwd, env, model, reasoningEffort, prompt, signal, native = false, readOnly = false,
  resumeConversationId = null, readOnlyExternalDirs = [],
  timeoutMs = native
    ? (readOnly ? 15 * 60 * 1000 : Math.max(15 * 60 * 1000, Math.min(45 * 60 * 1000, Number(process.env.TASKFLOW_NATIVE_CODER_TIMEOUT_MS) || 30 * 60 * 1000)))
    : 10 * 60 * 1000,
  onChunk, onEvent, onUsage, run = runProcess,
}) {
  signal?.throwIfAborted();
  if (Buffer.byteLength(prompt) > 4 * 1024 * 1024) throw Error('当前请求超过本机 CLI 的输入范围。');
  const effectiveResumeId = resolveResumeConversationId(resumeConversationId, cwd, native);
  const args = argumentsFor(model, normalizeEffort(reasoningEffort), native, readOnly, effectiveResumeId, readOnlyExternalDirs);
  const input = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
  const runEnv = native ? nativeProcessEnv(cwd, env) : env;
  const { result, conversationId } = await executeAntigravityWithStartupRetry({
    launch, args, cwd, runEnv, input, signal, timeoutMs, native, readOnly, onChunk, onEvent, onUsage, run,
  });
  recordConversationCwd(conversationId, cwd, native);
  const usage = formatAntigravityUsage(result);
  onUsage?.({ usage });
  return { text: result.response, usage, model, ...(conversationId ? { conversationId } : {}) };
}
