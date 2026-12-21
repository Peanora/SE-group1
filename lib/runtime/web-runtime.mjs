import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { createWindowsSandbox } from './windows-sandbox.mjs';
import { minimalEnv } from './managed-process.mjs';
import { buildMacosSeatbeltProfile, defaultSandboxExecutable, isSupportedSandboxPlatform } from './sandbox-platform.mjs';
import { decodeWebResponse, MAX_WEB_BODY, normalizeWebRequest, WEB_CSP, WebLineDecoder, WebRuntimeError } from './web-protocol.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const error = (code, message, status) => new WebRuntimeError(code, message, status);
const fail = (code, message, status) => { throw error(code, message, status); };
const QUEUE_LIMIT = 32;
export const DEFAULT_RESPONSE_PROTOCOL_BYTES = 4 * 1024 * 1024;
export const MAX_RESPONSE_PROTOCOL_BYTES = 256 * 1024 * 1024;
const CLOSE_GRACE_MS = 500;
const STOP_CONFIRM_MS = 5000;

function listPosixDescendants(rootPid) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  const out = spawnSync('/bin/ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', env: minimalEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
  if (out.status !== 0 || !out.stdout) return [];
  const children = new Map();
  for (const line of out.stdout.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)$/u);
    if (!match) continue;
    const pid = Number(match[1]), ppid = Number(match[2]);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const found = [], stack = [rootPid];
  while (stack.length) {
    for (const next of children.get(stack.pop()) ?? []) {
      found.push(next);
      stack.push(next);
    }
  }
  return found;
}

function killPosixDescendants(rootPid, tracked = []) {
  const pids = new Set([...tracked, ...listPosixDescendants(rootPid)]);
  for (const pid of pids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* The process may already have exited. */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* The process may already have exited. */ }
  }
}

// Only the host can reuse an opaque scope. Never accept a client-supplied prefix.
// Ordinary previews start with a fresh scope even when they use the same directory.
const cookieScopes = new WeakMap();
function cookieNamespaceFor(workspace, scope) {
  if (!scope || typeof scope !== 'object') fail('invalid_cookie_scope', 'Cookie 作用域无效。');
  const previous = cookieScopes.get(scope);
  if (previous) {
    if (!samePath(previous.workspace, workspace)) fail('invalid_cookie_scope', 'Cookie 作用域不可跨工作区复用。');
    return previous.namespace;
  }
  const namespace = `tf_${randomBytes(24).toString('hex')}_`;
  cookieScopes.set(scope, { workspace, namespace });
  return namespace;
}

// Cookies are shared by hostname across ports. Only the HTTP boundary knows the
// namespace; the candidate and trusted request() API retain app_* names.
function browserRequestHeaders(headers, namespace) {
  const forwarded = { ...headers };
  delete forwarded.cookie;
  if (typeof headers.cookie === 'string') {
    const cookies = headers.cookie.split(';').map(item => item.trim()).filter(item => item.startsWith(namespace))
      .map(item => item.slice(namespace.length));
    if (cookies.length) forwarded.cookie = cookies.join('; ');
  }
  return forwarded;
}

function browserResponseHeaders(headers, namespace) {
  const forwarded = { ...headers };
  if (headers['set-cookie']) forwarded['set-cookie'] = headers['set-cookie'].map(cookie => `${namespace}${cookie.trimStart()}`);
  return forwarded;
}

function readHttpBody(incoming, timeoutMs) {
  return new Promise((resolve, reject) => {
    let size = 0, settled = false;
    const chunks = [];
    const cleanup = () => {
      clearTimeout(timer); incoming.removeListener('data', data); incoming.removeListener('end', end);
      incoming.removeListener('aborted', aborted); incoming.removeListener('error', aborted);
      incoming.once('error', () => {});
    };
    const finish = (cause, value) => {
      if (settled) return;
      settled = true; cleanup();
      if (cause) { incoming.pause(); reject(cause); } else resolve(value);
    };
    const data = chunk => {
      size += chunk.length;
      if (size > MAX_WEB_BODY) finish(error('body_limit', '请求正文不能超过 256 KiB。', 413));
      else chunks.push(chunk);
    };
    const end = () => finish(null, Buffer.concat(chunks));
    const aborted = () => finish(error('request_aborted', 'HTTP 请求已中断。', 400));
    const timer = setTimeout(() => finish(error('request_timeout', 'HTTP 请求正文超时。', 408)), timeoutMs);
    incoming.on('data', data); incoming.once('end', end); incoming.once('aborted', aborted);
    incoming.on('error', aborted);
  });
}

async function checkedDirectory(directory) {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(directory), directory)) fail('invalid_workspace', '工作区及其父目录不可使用目录链接。');
}

async function checkedParents(directory) {
  for (let current = directory;; current = path.dirname(current)) {
    await checkedDirectory(current);
    if (path.dirname(current) === current) break;
  }
}

async function ensureDirectory(directory) {
  try { await mkdir(directory); } catch (cause) { if (cause.code !== 'EEXIST') throw cause; }
  await checkedDirectory(directory);
}

async function checkedFile(filename) {
  const info = await lstat(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !samePath(await realpath(filename), filename)) {
    fail('invalid_workspace', '源码与平台文件必须为无链接的普通文件。');
  }
  return info;
}

/** Git metadata and runtime data are not candidate source. All other files and directories are bound. */
async function sourceSnapshot(workspace) {
  let bytes = 0, count = 0;
  const entries = [], modules = new Map();
  const visit = async relative => {
    const directory = path.join(workspace, relative);
    await checkedDirectory(directory);
    for (const name of (await readdir(directory)).sort()) {
      const item = relative ? `${relative}/${name}` : name;
      if (item === '.git' || item === '.platform/tmp') continue;
      if (++count > 10_000) fail('source_limit', '源码文件数量超过运行限制。');
      const filename = path.join(workspace, item);
      const info = await lstat(filename);
      if (info.isDirectory()) { entries.push([item, 'directory']); await visit(item); }
      else {
        await checkedFile(filename);
        bytes += info.size;
        if (bytes > 64 * 1024 * 1024) fail('source_limit', '源码总大小超过运行限制。');
        const content = await readFile(filename);
        entries.push([item, hash(content)]);
        if (/^(?:src|public|migrations|tests|docs)\/[A-Za-z0-9_./-]+\.(?:mjs|cjs|js)$/u.test(item) && item.length <= 200) {
          modules.set(item, new Set(content.toString('utf8').split(/\r\n?|\n/u).flatMap((line, index) => line.trim() ? [index + 1] : [])));
        }
      }
    }
  };
  await visit('');
  return { hash: hash(JSON.stringify(entries)), files: count, bytes, modules };
}

const STARTUP_CODES = new Set(['sqlite_transaction_unsupported', 'application_module_failed', 'application_initialization_failed', 'invalid_application_factory', 'invalid_application_handler']);
function validSourceLocation(location, snapshot) {
  return Boolean(location && typeof location === 'object' && !Array.isArray(location)
    && Object.keys(location).sort().join(',') === 'line,name'
    && typeof location.name === 'string' && Number.isSafeInteger(location.line)
    && snapshot.modules.get(location.name)?.has(location.line));
}

function checkedStartupDiagnostic(raw, snapshot) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.phase !== 'startup' || !STARTUP_CODES.has(raw.code)
    || Object.keys(raw).some(key => !['phase', 'code', 'sourceLocation'].includes(key))) return null;
  const diagnostic = { phase: 'startup', code: raw.code };
  if (Object.hasOwn(raw, 'sourceLocation')) {
    const location = raw.sourceLocation;
    if (!validSourceLocation(location, snapshot)) return null;
    diagnostic.sourceLocation = { name: location.name, line: location.line };
  }
  return diagnostic;
}

const absolutePath = value => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');
const inRange = (value, lower, upper) => Number.isInteger(value) && value >= lower && value <= upper;

function validateOptions({
  workspace, executable, nodeExecutable, signal, timeoutMs, requestTimeoutMs,
  maxOutputBytes, maxResponseProtocolBytes, onEvent,
}) {
  if (!absolutePath(workspace)) fail('invalid_workspace', '运行工作区必须是绝对路径。');
  if (!absolutePath(executable) || !absolutePath(nodeExecutable)) fail('invalid_executable', '请配置绝对路径的 Windows MXC / macOS Seatbelt 执行程序。');
  if (!inRange(timeoutMs, 1, 600_000) || !inRange(requestTimeoutMs, 1, 60_000)
    || !inRange(maxOutputBytes, 1024, 4 * 1024 * 1024)
    || !inRange(maxResponseProtocolBytes, 64 * 1024, MAX_RESPONSE_PROTOCOL_BYTES)) fail('invalid_budget', '运行预算无效。');
  if (signal !== undefined && !(signal instanceof AbortSignal)) fail('invalid_signal', '停止信号无效。');
  if (typeof onEvent !== 'function') fail('invalid_observer', '事件观察器无效。');
  if (!isSupportedSandboxPlatform()) fail('unsupported_environment', 'Web 运行器需要 Windows MXC 或 macOS Seatbelt 环境。');
}

async function prepareWorkspace(workspace, executable, nodeExecutable) {
  await checkedParents(workspace);
  await access(executable); await access(nodeExecutable);
  const appFile = path.join(workspace, 'src', 'app.mjs');
  await checkedParents(path.dirname(appFile)); await checkedFile(appFile);
  const platform = path.join(workspace, '.platform'), temporary = path.join(platform, 'tmp');
  await ensureDirectory(platform); await ensureDirectory(temporary);
  const databasePath = path.join(temporary, 'app.sqlite');
  try { await checkedFile(databasePath); } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
  const workerFile = path.join(platform, 'web-worker.cjs');
  const workerSource = await readFile(new URL('./web-worker.cjs', import.meta.url));
  try {
    await checkedFile(workerFile);
    if (hash(await readFile(workerFile)) !== hash(workerSource)) fail('invalid_worker', '工作区包含非平台提供的 Web worker。');
  } catch (cause) {
    if (cause.code !== 'ENOENT') throw cause;
    await writeFile(workerFile, workerSource, { flag: 'wx', mode: 0o400 });
    await checkedFile(workerFile);
  }
  const snapshot = await sourceSnapshot(workspace);
  const checkSnapshot = async () => {
    if ((await sourceSnapshot(workspace)).hash !== snapshot.hash || hash(await readFile(workerFile)) !== hash(workerSource)) {
      fail('source_changed', '运行期间源码或平台 worker 已变化。', 503);
    }
  };
  return { temporary, workerFile, workerSource, snapshot, checkSnapshot };
}

function validateProxyHeaders(incoming, origin) {
  if (incoming.headers.host !== new URL(origin).host) fail('invalid_host', '应用 Host 无效。', 403);
  if (incoming.headers.origin !== undefined && incoming.headers.origin !== origin) fail('invalid_origin', '请从当前应用预览发起请求。', 403);
  if (incoming.headers.upgrade || incoming.headers.expect || incoming.headers['transfer-encoding']) fail('unsupported_protocol', '应用预览不支持升级或流式协议。', 400);
  if (Number(incoming.headers['content-length'] ?? 0) > MAX_WEB_BODY) fail('body_limit', '请求正文不能超过 256 KiB。', 413);
}

function createRuntimeProxy({ request, cookieNamespace, requestTimeoutMs, getOrigin }) {
  let incomingRequests = 0;
  const server = http.createServer(async (incoming, response) => {
    response.setHeader('Content-Security-Policy', WEB_CSP); response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer'); response.setHeader('Cache-Control', 'no-store'); response.setHeader('Connection', 'close');
    let admitted = false;
    try {
      if (incomingRequests >= QUEUE_LIMIT) fail('queue_limit', '应用 HTTP 请求队列已满。', 429);
      incomingRequests++; admitted = true;
      validateProxyHeaders(incoming, getOrigin());
      const bytes = await readHttpBody(incoming, requestTimeoutMs);
      let body;
      try { body = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { fail('invalid_body', '请求正文必须是 UTF-8 文本。', 400); }
      const result = await request({ method: incoming.method, path: incoming.url,
        headers: browserRequestHeaders(incoming.headers, cookieNamespace), body });
      response.writeHead(result.status, { ...browserResponseHeaders(result.headers, cookieNamespace), 'Content-Length': result.body.length });
      response.end(incoming.method === 'HEAD' ? undefined : result.body);
    } catch (cause) {
      if (response.destroyed) return;
      const status = cause instanceof WebRuntimeError ? cause.statusCode : 502;
      const body = Buffer.from(JSON.stringify({ error: cause instanceof WebRuntimeError ? cause.message : '应用请求失败。' }));
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length }); response.end(body);
    } finally { if (admitted) incomingRequests--; }
  });
  server.on('upgrade', (_request, socket) => { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });
  server.on('connect', (_request, socket) => { socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n'); });
  for (const type of ['checkContinue', 'checkExpectation']) server.on(type, (_request, response) => {
    response.writeHead(417, { Connection: 'close', 'Content-Length': 0 }); response.end();
  });
  server.requestTimeout = requestTimeoutMs; server.headersTimeout = Math.min(10_000, requestTimeoutMs); server.maxHeadersCount = 64;
  server.maxConnections = 64;
  return server;
}

function spawnWorker({ workspace, executable, nodeExecutable, workerFile, control, temporary }) {
  const isMacos = process.platform === 'darwin';
  const spawnArgs = isMacos
    ? ['-p', buildMacosSeatbeltProfile({ workspace, nodeExecutable, writable: false }),
      nodeExecutable, '--preserve-symlinks', '--preserve-symlinks-main', workerFile]
    : ['sandbox', '-P', 'taskflow', '-C', workspace,
      '-c', 'windows.sandbox="mxc"',
      '-c', 'permissions.taskflow.filesystem={ ":minimal"="read", ":workspace_roots"={ "."="read", ".platform/tmp"="write" } }',
      '-c', 'permissions.taskflow.network.enabled=false',
      nodeExecutable, '--preserve-symlinks', '--preserve-symlinks-main', workerFile];
  return spawn(executable, spawnArgs, {
    cwd: workspace, env: minimalEnv({ CODEX_HOME: control, TEMP: temporary, TMP: temporary, TMPDIR: temporary }),
    shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
  });
}

async function releaseControlDirectory(control, confirmed) {
  if (!control || !confirmed) return control ?? null;
  try {
    const parent = await realpath(os.tmpdir()), canonical = await realpath(control), relative = path.relative(parent, canonical);
    if (!path.isAbsolute(relative) && !relative.startsWith('..') && path.basename(canonical).startsWith('taskflow-web-control-')) {
      await rm(canonical, { recursive: true, force: true });
      return null;
    }
  } catch { /* Preserve a failed cleanup path for reconciliation. */ }
  return control;
}

function terminationStatus(confirmed, stopReason, sourceUnchanged, failure) {
  if (!confirmed) return 'reconciliation_required';
  if (stopReason === 'timed_out' || stopReason === 'request_timeout') return 'timed_out';
  return !sourceUnchanged || failure ? 'failed' : 'stopped';
}

function failureDetails(failure) {
  return { error: failure?.message ?? null, errorCode: failure?.code ?? null };
}

function createWorkerChannel({
  state, checkSnapshot, snapshot, currentError, fatal, event,
  requestTimeoutMs, maxOutputBytes, maxResponseProtocolBytes = DEFAULT_RESPONSE_PROTOCOL_BYTES,
}) {
  let active = null, processing = false, queue = [], ready = false, startupDiagnostic = null, stopAck = false;
  let stdoutBytes = 0, stderrBytes = 0, controlProtocolBytes = 0, responseProtocolBytes = 0, stderr = '';
  let readyResolve, readyReject;
  const readyPromise = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  // Attach now: cancellation can settle startup before the caller begins awaiting it.
  readyPromise.catch(() => {});
  const rejectWork = cause => {
    if (active) { clearTimeout(active.timer); active.reject(cause); active = null; }
    for (const item of queue) { clearTimeout(item.timer); item.reject(cause); }
    queue = [];
  };
  const pump = async () => {
    if (processing || active || state.stopReason || !ready || !queue.length) return;
    processing = true;
    const item = queue.shift();
    active = item;
    try {
      await checkSnapshot();
      if (state.stopReason || active !== item) { item.reject(currentError()); return; }
      item.sent = true;
      state.child.stdin.write(`${JSON.stringify({ type: 'request', id: item.id, request: item.request })}\n`);
    } catch (cause) { item.reject(cause); fatal(cause); }
    finally { processing = false; }
  };
  const request = input => {
    let normalized;
    try { normalized = normalizeWebRequest(input); } catch (cause) { return Promise.reject(cause); }
    if (state.stopReason || !ready) return Promise.reject(currentError());
    if (queue.length + (active ? 1 : 0) >= QUEUE_LIMIT) return Promise.reject(error('queue_limit', '应用请求队列已满。', 429));
    return new Promise((resolve, reject) => {
      const item = { id: randomUUID(), request: normalized, resolve, reject, timer: null, sent: false };
      item.timer = setTimeout(() => {
        const cause = error('request_timeout', '应用请求超时。', 504);
        if (active === item) fatal(cause);
        else {
          const index = queue.indexOf(item);
          if (index >= 0) { queue.splice(index, 1); item.reject(cause); event('request_timeout', { phase: 'queued' }); }
        }
      }, requestTimeoutMs);
      queue.push(item); void pump();
    });
  };
  const checkLogBudget = () => {
    if (controlProtocolBytes + stderrBytes > maxOutputBytes) fail('output_limit', '应用日志或控制输出超过预算。', 502);
  };
  const acceptControl = bytes => { controlProtocolBytes += bytes; checkLogBudget(); };
  function receiveResponse(message, bytes) {
    if (message.type !== 'response' || Object.keys(message).sort().join(',') !== 'id,response,type' || !ready || state.stopReason
      || !active || !active.sent || message.id !== active.id || active.responding) fail('protocol_error', '应用消息类型、阶段或请求编号无效。', 502);
    const response = decodeWebResponse(message.response);
    responseProtocolBytes += bytes;
    if (responseProtocolBytes > maxResponseProtocolBytes) fail('output_limit', '应用响应协议总量超过预算。', 502);
    const item = active; item.responding = true;
    void (async () => {
      try {
        await checkSnapshot();
        if (state.stopReason || active !== item) return;
        clearTimeout(item.timer); active = null; item.resolve(response); event('response', { status: response.status });
        void pump();
      } catch (cause) { fatal(cause); }
    })();
  }
  const receive = (message, bytes) => {
    const starting = !ready && !state.stopReason && !startupDiagnostic;
    if (message.type === 'startup_error' && Object.keys(message).sort().join(',') === 'diagnostic,type' && starting) {
      const diagnostic = checkedStartupDiagnostic(message.diagnostic, snapshot);
      if (!diagnostic) fail('protocol_error', '应用启动诊断不符合受控格式。', 502);
      acceptControl(bytes);
      startupDiagnostic = diagnostic; state.failure = error('startup_failed', '受控应用启动失败。', 503); return;
    }
    if (message.type === 'ready' && Object.keys(message).length === 1 && starting) {
      acceptControl(bytes); ready = true; readyResolve(); return;
    }
    if (message.type === 'stopped' && Object.keys(message).length === 1 && state.stopReason && !stopAck) {
      acceptControl(bytes); stopAck = true; return;
    }
    receiveResponse(message, bytes);
  };
  const decoder = new WebLineDecoder(receive);
  const capture = (kind, chunk) => {
    if (state.finalized) return;
    try {
      if (kind === 'stderr') {
        stderrBytes += chunk.length;
        checkLogBudget();
        stderr += chunk.toString('utf8');
      } else {
        stdoutBytes += chunk.length;
        // Also bound raw bytes before framing so incomplete output cannot escape either budget.
        if (stdoutBytes > maxResponseProtocolBytes + maxOutputBytes) fail('output_limit', '应用协议输出超过预算。', 502);
        decoder.push(chunk);
      }
    } catch (cause) { fatal(cause); }
  };
  return {
    request,
    capture,
    end: () => decoder.end(),
    get ready() { return ready; },
    readyPromise,
    reject(cause) {
      rejectWork(cause);
      readyReject(cause);
    },
    report(confirmed, sourceUnchanged) {
      return {
        stdoutBytes, stderrBytes, controlProtocolBytes, responseProtocolBytes, maxResponseProtocolBytes, stderr, stopAcknowledged: stopAck,
        ...(startupDiagnostic && sourceUnchanged && confirmed && !ready ? { startupDiagnostic } : {}),
      };
    },
  };
}

/** Trusted server API. There is no injectable command, environment, network target or passed flag. */
export async function startWebRuntime({ workspace, cookieScope = {}, executable = defaultSandboxExecutable(), nodeExecutable = process.execPath,
  signal, timeoutMs = 180_000, requestTimeoutMs = 10_000, maxOutputBytes = 262_144,
  maxResponseProtocolBytes = DEFAULT_RESPONSE_PROTOCOL_BYTES, onEvent = () => {} } = {}) {
  validateOptions({ workspace, executable, nodeExecutable, signal, timeoutMs, requestTimeoutMs, maxOutputBytes, maxResponseProtocolBytes, onEvent });
  if (signal?.aborted) fail('cancelled', '运行已取消。', 503);
  workspace = path.resolve(workspace);
  const cookieNamespace = cookieNamespaceFor(workspace, cookieScope);
  const prepared = await prepareWorkspace(workspace, executable, nodeExecutable);
  return launchRuntime({
    workspace, executable, nodeExecutable, signal, timeoutMs, requestTimeoutMs, maxOutputBytes, maxResponseProtocolBytes, onEvent,
    cookieNamespace, ...prepared,
  });
}

async function launchRuntime({
  workspace, executable, nodeExecutable, signal, timeoutMs, requestTimeoutMs, maxOutputBytes, maxResponseProtocolBytes, onEvent,
  cookieNamespace, temporary, workerFile, workerSource, snapshot, checkSnapshot,
}) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) controller.abort();
  const started = Date.now(), startedAt = new Date(started).toISOString();
  const state = { child: null, stopReason: null, failure: null, finalized: false };
  let deadlineTimer, control, server, forceTimer, confirmationTimer, finishResolve;
  let exited = false, terminationRequested = false;
  const done = new Promise(resolve => { finishResolve = resolve; });
  const event = (type, details = {}) => { try { onEvent({ type, time: new Date().toISOString(), ...details }); } catch { /* Observers cannot change runtime state. */ } };
  const currentError = () => state.failure ?? error(state.stopReason === 'timed_out' ? 'timed_out' : state.stopReason === 'cancelled' ? 'cancelled' : 'stopped', '应用运行已停止。', 503);
  const ensureRunning = () => {
    if (state.stopReason) throw currentError();
  };
  const closeProxy = () => {
    if (!server) return;
    server.close(() => {});
    server.closeAllConnections();
  };
  const finalize = async (exitCode, exitSignal, confirmed) => {
    if (state.finalized) return;
    state.finalized = true;
    clearTimeout(deadlineTimer); clearTimeout(forceTimer); clearTimeout(confirmationTimer);
    signal?.removeEventListener('abort', abort); controller.signal.removeEventListener('abort', cancelled);
    if (process.platform !== 'win32' && state.child?.pid) killPosixDescendants(state.child.pid, posixDescendants);
    if (!state.stopReason) { state.stopReason = 'unexpected_exit'; state.failure ??= error('unexpected_exit', '应用进程意外退出。', 503); }
    channel.reject(currentError()); closeProxy();
    let sourceUnchanged = false;
    try { await checkSnapshot(); sourceUnchanged = true; }
    catch { state.failure ??= error('source_changed', '运行结束时源码或平台 worker 校验失败。', 503); }
    const controlDirectory = await releaseControlDirectory(control, confirmed);
    const result = {
      status: terminationStatus(confirmed, state.stopReason, sourceUnchanged, state.failure),
      stopReason: state.stopReason, terminationConfirmed: confirmed, exitCode, signal: exitSignal,
      pid: state.child?.pid ?? null, startedAt, finishedAt: new Date().toISOString(), durationMs: Date.now() - started,
      sourceHash: snapshot.hash, sourceUnchanged, workerHash: hash(workerSource), controlDirectory,
      ...failureDetails(state.failure),
      ...channel.report(confirmed, sourceUnchanged),
    };
    event('closed', { status: result.status, terminationConfirmed: confirmed }); finishResolve(result);
  };
  const posixDescendants = new Set();
  const trackPosixDescendants = () => {
    if (process.platform === 'win32' || !state.child?.pid) return;
    for (const pid of listPosixDescendants(state.child.pid)) posixDescendants.add(pid);
  };
  const killTree = () => {
    if (!state.child?.pid || exited || state.finalized) return;
    if (process.platform === 'win32') {
      const killer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(state.child.pid), '/T', '/F'], {
        shell: false, windowsHide: true, env: minimalEnv(), stdio: 'ignore',
      });
      killer.on('error', () => { try { state.child.kill(); } catch { /* Stop confirmation remains required. */ } });
    } else {
      killPosixDescendants(state.child.pid, posixDescendants);
      try { process.kill(-state.child.pid, 'SIGKILL'); }
      catch { try { state.child.kill('SIGKILL'); } catch { /* Stop confirmation remains required. */ } }
    }
    confirmationTimer = setTimeout(() => {
      state.child.stdin.destroy(); state.child.stdout.destroy(); state.child.stderr.destroy(); state.child.unref();
      void finalize(null, null, false);
    }, STOP_CONFIRM_MS);
  };
  const stop = (reason = 'stopped', cause = null, graceful = true) => {
    if (!state.stopReason) {
      state.stopReason = reason; state.failure = cause; channel.reject(currentError()); closeProxy();
      event('stopping', { reason });
    }
    // A stop request may precede process creation. Repeated stop calls must still
    // terminate a child that became available later, without scheduling two kills.
    if (state.child && !exited && !state.finalized && !terminationRequested) {
      terminationRequested = true;
      trackPosixDescendants();
      if (graceful && channel.ready) {
        state.child.stdin.end(`${JSON.stringify({ type: 'stop' })}\n`);
        forceTimer = setTimeout(killTree, CLOSE_GRACE_MS);
      } else killTree();
    }
    return done;
  };
  function cancelled() { void stop('cancelled', null); }
  controller.signal.addEventListener('abort', cancelled, { once: true });
  const fatal = cause => {
    if (state.stopReason && cause.code === 'output_limit') state.failure ??= cause;
    void stop(cause.code === 'request_timeout' ? 'request_timeout' : 'protocol_error', cause, false);
  };
  const channel = createWorkerChannel({ state, checkSnapshot, snapshot, currentError, fatal, event, requestTimeoutMs, maxOutputBytes, maxResponseProtocolBytes });
  const { request, capture, readyPromise } = channel;
  try {
    // Record the deadline before aborting preflight, keeping cancellation distinct from elapsed time.
    deadlineTimer = setTimeout(() => { void stop('timed_out', error('timed_out', '应用运行超过总时长预算。', 503), false); controller.abort(); }, timeoutMs);
    const sandbox = createWindowsSandbox({ executable, nodeExecutable });
    const environment = await sandbox.preflight({ workspace, signal: controller.signal });
    await checkSnapshot();
    if (controller.signal.aborted || state.stopReason) throw currentError();
    control = await mkdtemp(path.join(await realpath(os.tmpdir()), 'taskflow-web-control-'));
    event('prepared', { phase: 'control_directory' });
    // Cancellation can arrive during either filesystem await above. No async gap
    // is allowed between this final admission check and spawning the process.
    if (controller.signal.aborted || state.stopReason) throw currentError();
    state.child = spawnWorker({ workspace, executable, nodeExecutable, workerFile, control, temporary });
    state.child.stdout.on('data', chunk => capture('stdout', chunk)); state.child.stderr.on('data', chunk => capture('stderr', chunk));
    state.child.stdin.on('error', () => { if (!state.stopReason) fatal(error('stdin_closed', '应用输入通道意外关闭。', 503)); });
    state.child.on('error', () => { state.failure ??= error('spawn_failed', '无法启动受限应用进程。', 503); state.stopReason ??= 'spawn_failed'; void finalize(null, null, true); });
    state.child.on('close', (code, exitSignal) => {
      exited = true;
      try { channel.end(); } catch (cause) { state.failure ??= cause; state.stopReason ??= 'protocol_error'; }
      if (code !== 0 && !state.stopReason) state.failure ??= error('unexpected_exit', '应用进程异常退出。', 503);
      void finalize(code, exitSignal, true);
    });
    event('started', { pid: state.child.pid, environment: environment.kind });
    let startupTimer;
    try {
      await Promise.race([readyPromise, new Promise((_, reject) => { startupTimer = setTimeout(() => {
        const cause = error('startup_timeout', '应用初始化超时。', 504); void stop('request_timeout', cause, false); reject(cause);
      }, requestTimeoutMs); })]);
    } finally { clearTimeout(startupTimer); }
    await checkSnapshot();
    ensureRunning();
    let origin;
    server = createRuntimeProxy({ request, cookieNamespace, requestTimeoutMs, getOrigin: () => origin });
    event('proxy_preparing');
    ensureRunning();
    // server.close() may cancel an in-flight listen without invoking its callback.
    // Process shutdown must therefore settle proxy startup as well.
    await Promise.race([
      new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); }),
      done.then(() => { throw currentError(); }),
    ]);
    origin = `http://localhost:${server.address().port}`;
    ensureRunning();
    event('ready', { url: origin });
    ensureRunning();
    return { url: origin, request, stop: () => stop(), done, pid: state.child.pid };
  } catch (cause) {
    if (!state.child) {
      if (!state.stopReason) { state.failure ??= cause; state.stopReason = controller.signal.aborted ? 'cancelled' : 'preflight_failed'; }
      await finalize(null, null, cause?.reconciliationRequired !== true);
    } else { void stop('startup_failed', cause, false); await done; closeProxy(); }
    const failureResult = await done;
    const thrown = cause instanceof Error ? cause : new Error('Web 运行器启动失败。'); thrown.result = failureResult; throw thrown;
  }
}
