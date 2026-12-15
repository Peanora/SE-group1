import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import { runProcess } from '../../lib/runtime/managed-process.mjs';
import { normalizeEffort } from './discovery-meta.mjs';

function argumentsFor(model, effort, native) {
  const deny = ['mcp(*)', 'read_url(*)', 'execute_url(*)'];
  if (!native) deny.push('command(*)', 'read_file(*)', 'write_file(*)');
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
    ...(model && model !== 'agy-default' ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
  ];
}

function reportTool(step, seen, onEvent) {
  const name = step.tool_name || step.tool_info?.name;
  if (step.state !== 'DONE' || seen.has(step.step_index)) return;
  const params = step.tool_info?.parameters;
  if (name === 'run_command') onEvent?.({ type: 'commandExecution' });
  else if (['write_to_file', 'replace_file_content', 'multi_replace_file_content'].includes(name)) {
    onEvent?.({ type: 'fileChange', changes: [{ path: params?.TargetFile ?? params?.target_file }] });
  }
  seen.add(step.step_index);
}

function validateOutput(output, result, native) {
  if (output.stopReason === 'timeout') throw Error('Antigravity CLI 执行超时。');
  if (output.truncated) throw Error('Antigravity CLI 输出过长，已停止。');
  if (!output.terminationConfirmed || output.stopReason || output.exitCode !== 0 ||
      result?.status !== 'SUCCESS' || result.error || typeof result.response !== 'string' ||
      (!native && !result.response.trim())) {
    throw Error('Antigravity 未成功完成。请先启动 agy 登录，检查所选模型、额度与 CLI 版本。');
  }
}

function eventStream({ native, onChunk, onEvent }) {
  const decoder = new StringDecoder('utf8');
  const seen = new Set();
  let pending = '', streamed = false, received = false, result, invalid = false;
  function consumeStep(step) {
    if (step?.step_type === 'tool' || step?.tool_name || step?.tool_info) {
      if (!native) invalid = true;
      else reportTool(step, seen, onEvent);
    } else if (step?.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
      streamed = true;
      onChunk?.(step.text_delta);
    }
  }
  function consume(line) {
    if (!line.trim()) return;
    let row;
    try { row = JSON.parse(line); } catch { invalid = true; return; }
    if (invalid || result || !row || row.event === 'error') invalid = true;
    else if (row.event === 'result') result = row.result;
    else if (row.event === 'step_update') consumeStep(row.step_update);
    else if (row.event !== 'init' || row.init?.permission_mode !== (native ? 'proceed-in-sandbox' : 'strict')) invalid = true;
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
    if (invalid) throw Error('Antigravity 回执无效或文本阶段出现本机工具操作。');
    validateOutput(output, result, native);
    if (!streamed) onChunk?.(result.response);
    return result;
  }
  return { onStdout, finish };
}

// One stdin message per isolated process. Only a successful terminal receipt
// authorizes the host to consume a reply or inspect the candidate changes.
export async function runAntigravity({
  launch, cwd, env, model, reasoningEffort, prompt, signal, native = false,
  onChunk, onEvent, onUsage, run = runProcess,
}) {
  signal?.throwIfAborted();
  if (Buffer.byteLength(prompt) > 4 * 1024 * 1024) throw Error('当前请求超过本机 CLI 的输入范围。');
  const args = argumentsFor(model, normalizeEffort(reasoningEffort), native);
  const { onStdout, finish } = eventStream({ native, onChunk, onEvent });
  const input = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
  if (native) {
    env = { ...env, TEMP: path.join(cwd, '.taskflow-tmp'), TMP: path.join(cwd, '.taskflow-tmp'),
      TMPDIR: path.join(cwd, '.taskflow-tmp') };
    if (process.platform === 'win32') {
      env.PATH += ';' + [path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
        path.join(env.ProgramFiles, 'PowerShell', '7'), path.join(env.ProgramFiles, 'Git', 'cmd')].join(';');
    }
  }
  onUsage?.({ sent: true });
  const output = await run(launch.command, [...launch.prefix, ...args], {
    cwd, env, input, signal, onStdout, timeoutMs: 3600000, maxOutputBytes: (native ? 32 : 4) * 1024 * 1024,
  });
  signal?.throwIfAborted();
  const result = finish(output);
  const usage = { inputTokens: result.usage?.input_tokens, outputTokens: result.usage?.output_tokens,
    cachedInputTokens: result.usage?.cache_read_tokens };
  onUsage?.({ usage });
  return { text: result.response, usage, model };
}
