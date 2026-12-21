import { spawn } from 'node:child_process';
import { minimalEnv } from '../runtime/managed-process.mjs';

const PROTOCOL_VERSION = '2025-03-26';
const CLIENT_INFO = { name: 'taskflow-workbench', version: '1.0.0' };
const MAX_HTTP_BYTES = 2 * 1024 * 1024;
const ANSI_ESCAPE_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/gu;

export function extractMcpReceiptError(receipt, maxLength = 360) {
  const parts = Array.isArray(receipt?.content) ? receipt.content : [];
  const text = parts
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join(' ')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!text) return '';
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

export function isUnityMcpTarget(target = null, probe = null) {
  const haystack = [
    probe?.serverName,
    target?.presetId,
    target?.id,
    target?.name,
    target?.command,
  ].filter(Boolean).join(' ');
  return /unity/iu.test(haystack);
}

function parseJsonOrSse(text, contentType = '') {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  if (contentType.toLowerCase().includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    const result = lastSseEnvelope(trimmed);
    if (result) return result;
  }
  return JSON.parse(trimmed);
}

function lastSseEnvelope(trimmed) {
  const lines = trimmed.split(/\r?\n/u);
  let lastJson = null;
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const parsed = JSON.parse(data);
      if (parsed && (Object.hasOwn(parsed, 'result') || Object.hasOwn(parsed, 'error'))) {
        lastJson = parsed;
      }
    } catch { /* skip non-json SSE data frames */ }
  }
  return lastJson;
}

async function httpJsonRpc({ url, bearerToken, sessionId, payload, fetchImpl, signal }) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
  };
  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    redirect: 'follow',
    signal,
  });
  const nextSessionId = response.headers.get('mcp-session-id') || sessionId || '';
  const text = await response.text();
  if (text.length > MAX_HTTP_BYTES) {
    throw new Error('MCP 服务响应体积超出 2 MiB 限制。');
  }
  if (!response.ok) {
    const hint = text.trim().slice(0, 220);
    throw new Error(`HTTP ${response.status}${hint ? `：${hint}` : ''}`);
  }
  if (response.status === 202 || !text.trim()) {
    return { sessionId: nextSessionId, envelope: null };
  }
  const envelope = parseJsonOrSse(text, response.headers.get('content-type') || '');
  if (envelope?.error) {
    const errMsg = envelope.error.message || JSON.stringify(envelope.error);
    throw new Error(`MCP 错误 (${envelope.error.code ?? 'rpc'}): ${errMsg}`);
  }
  return { sessionId: nextSessionId, envelope };
}

function callReceipt(result, serverInfo, startedAt) {
  if (!result) throw new Error('MCP 工具未返回执行回执。');
  return {
    ok: !result.isError,
    latencyMs: Date.now() - startedAt,
    content: result.content ?? [],
    isError: Boolean(result.isError),
    serverName: String(serverInfo.name || ''),
    serverVersion: String(serverInfo.version || ''),
  };
}

async function runHttpMcp(config, { fetchImpl = fetch, timeoutMs = 15_000, toolCall = null, signal: parent = undefined } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  signal.throwIfAborted();
  const startedAt = Date.now();
  const initRes = await httpJsonRpc({
    url: config.url,
    bearerToken: config.bearerToken,
    sessionId: '',
    payload: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
    },
    fetchImpl,
    signal,
  });
  const sessionId = initRes.sessionId;
  const serverInfo = initRes.envelope?.result?.serverInfo ?? {};

  // Send notifications/initialized (best-effort; some lightweight servers ignore notifications)
  await httpJsonRpc({
    url: config.url,
    bearerToken: config.bearerToken,
    sessionId,
    payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
    fetchImpl,
    signal,
  }).catch(() => {});

  if (toolCall) {
    signal.throwIfAborted();
    const callRes = await httpJsonRpc({
      url: config.url,
      bearerToken: config.bearerToken,
      sessionId,
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: toolCall.name, arguments: toolCall.arguments ?? {} },
      },
      fetchImpl,
      signal,
    });
    return callReceipt(callRes.envelope?.result, serverInfo, startedAt);
  }

  const listRes = await httpJsonRpc({
    url: config.url,
    bearerToken: config.bearerToken,
    sessionId,
    payload: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    fetchImpl,
    signal,
  });
  return toolListReceipt(listRes.envelope?.result, serverInfo, startedAt);
}

function toolListReceipt(result, serverInfo, startedAt) {
  const rawTools = Array.isArray(result?.tools) ? result.tools : [];
  const tools = rawTools.slice(0, 120).map(t => ({
    name: String(t?.name || ''),
    description: String(t?.description || '').slice(0, 400),
    inputSchema: t?.inputSchema ?? null,
  })).filter(t => t.name);

  return {
    ok: true,
    latencyMs: Date.now() - startedAt,
    serverName: String(serverInfo.name || ''),
    serverVersion: String(serverInfo.version || ''),
    toolCount: tools.length,
    tools,
    testedAt: new Date().toISOString(),
  };
}

async function runStdioMcp(config, { spawnImpl = spawn, timeoutMs = 20_000, toolCall = null, signal = undefined } = {}) {
  signal?.throwIfAborted();
  const startedAt = Date.now();
  const cmd = String(config.command || '').trim();
  const args = Array.isArray(config.args) ? config.args.map(String) : [];
  if (!cmd) throw new Error('请填写 Stdio 启动命令。');

  const env = {
    ...minimalEnv(),
    ...(config.env && typeof config.env === 'object' ? config.env : {}),
  };
  const needsWindowsShell = process.platform === 'win32' && /^(npx|npm|pnpm|yarn|uvx|uv|python|python3)$/i.test(cmd);

  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = '';
    let stderrText = '';
    const pending = new Map();

    const child = spawnImpl(cmd, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: needsWindowsShell,
    });

    const cleanup = () => {
      signal?.removeEventListener('abort', abort);
      try { child.stdin?.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    };

    const failAll = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const succeed = data => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(data);
    };

    const abort = () => failAll(signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => {
      failAll(new Error(`Stdio MCP 进程响应超时（${Math.round(timeoutMs / 1000)}s）。${stderrText ? `Stderr: ${stderrText.slice(0, 200)}` : ''}`));
    }, timeoutMs);

    const sendRpc = (id, method, params) => new Promise((res, rej) => {
      signal?.throwIfAborted();
      if (settled) return rej(new Error('MCP 连接已关闭。'));
      if (id !== null) pending.set(id, { res, rej });
      const msg = id !== null
        ? { jsonrpc: '2.0', id, method, params }
        : { jsonrpc: '2.0', method, ...(params ? { params } : {}) };
      try {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
        if (id === null) res(null);
      } catch (err) {
        if (id !== null) pending.delete(id);
        rej(err);
      }
    });

    child.on('error', err => failAll(new Error(`无法启动 MCP 进程「${cmd}」：${err.message}`)));
    child.stderr?.on('data', chunk => {
      if (stderrText.length < 2000) stderrText += chunk.toString('utf8');
    });
    child.on('exit', code => {
      if (!settled) {
        failAll(new Error(`MCP 进程提前退出（exit ${code}）。${stderrText.trim().slice(0, 220)}`));
      }
    });

    child.stdout?.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
        if (!line || !line.startsWith('{')) continue;
        try {
          const msg = JSON.parse(line);
          if (msg && Object.hasOwn(msg, 'id') && pending.has(msg.id)) {
            const waiter = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) waiter.rej(new Error(`MCP 错误 (${msg.error.code ?? 'rpc'}): ${msg.error.message || JSON.stringify(msg.error)}`));
            else waiter.res(msg.result ?? {});
          }
        } catch { /* ignore non-JSON stdout logs */ }
      }
    });

    (async () => {
      try {
        const initResult = await sendRpc(1, 'initialize', {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        });
        const serverInfo = initResult?.serverInfo ?? {};
        await sendRpc(null, 'notifications/initialized');

        if (toolCall) {
          const callResult = await sendRpc(2, 'tools/call', {
            name: toolCall.name,
            arguments: toolCall.arguments ?? {},
          });
          succeed(callReceipt(callResult, serverInfo, startedAt));
          return;
        }

        const listResult = await sendRpc(2, 'tools/list', {});
        succeed(toolListReceipt(listResult, serverInfo, startedAt));
      } catch (err) {
        failAll(err);
      }
    })();
  });
}

async function checkUnityHostReady(config, probe, options) {
  if (probe.toolCount !== 0 || !isUnityMcpTarget(config, probe)) return probe;
  let detail = '';
  try {
    const check = await callMcpTool(
      config,
      { name: 'editor.status', arguments: {} },
      { ...options, timeoutMs: Math.min(options.timeoutMs ?? 8_000, 8_000) },
    );
    if (check.isError || !check.ok) detail = extractMcpReceiptError(check);
  } catch (err) {
    detail = err instanceof Error ? err.message : String(err);
  }
  const suffix = detail ? ` 详情：${detail}` : '';
  const lead = /not a unity project/iu.test(detail)
    ? '目标路径不是有效的 Unity 工程目录（缺少 Assets / ProjectSettings）。请将 --project-path 指向真正的 Unity 工程，或移除该参数以自动连接当前打开的编辑器。'
    : 'Unity MCP CLI 已启动，但未发现已打开的 Unity 编辑器或可达的 Pipeline 服务（返回 0 个工具）。请先在 Unity Hub 打开目标工程并确认 Pipeline 服务已运行。';
  throw Object.assign(
    new Error(`${lead}${suffix}`),
    { code: 'mcp_host_unavailable', toolCount: 0 },
  );
}

export async function probeMcpServer(config, options = {}) {
  const probe = config.transport === 'stdio'
    ? await runStdioMcp(config, options)
    : await runHttpMcp(config, options);
  return checkUnityHostReady(config, probe, options);
}

export async function callMcpTool(config, { name, arguments: args = {} }, options = {}) {
  if (!name || typeof name !== 'string') {
    throw new Error('请指定要调用的 MCP 工具名称。');
  }
  if (config.transport === 'stdio') {
    return runStdioMcp(config, { ...options, toolCall: { name, arguments: args } });
  }
  return runHttpMcp(config, { ...options, toolCall: { name, arguments: args } });
}
