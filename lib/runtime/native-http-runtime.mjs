import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { minimalEnv } from './managed-process.mjs';
import { installedPython } from './python-installation.mjs';

const UNSAFE_CMD_RE = /[;&|<>`\r\n]/u;
const ALLOWED_START_BINARIES = new Set(['node', 'python', 'python3', 'uvicorn', 'npx', 'npm', 'npm.cmd', 'pnpm', 'yarn']);

function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

export function parseSafeStartCommand(commandText, port, { allowTrusted = false } = {}) {
  const raw = String(commandText || '').trim();
  if (!raw || UNSAFE_CMD_RE.test(raw)) {
    throw new Error(`不安全的本机启动命令：${raw || '(空)'}`);
  }
  const expanded = raw
    .replace(/\$\{PORT(?::-[0-9]+)?\}/gu, String(port))
    .replace(/\$PORT\b/gu, String(port))
    .replace(/0\.0\.0\.0/gu, '127.0.0.1');
  const tokens = expanded.split(/\s+/u).filter(Boolean);
  const bin = tokens[0];
  if (!bin || (!allowTrusted && !ALLOWED_START_BINARIES.has(bin))) {
    throw new Error(`本机 HTTP 运行器不支持的启动程序：${bin || '(空)'}`);
  }
  const isWin = process.platform === 'win32';
  const executable = bin === 'node'
    ? process.execPath
    : (isWin && ['npm', 'npx', 'pnpm', 'yarn'].includes(bin) ? `${bin}.cmd` : bin);
  return { executable, args: tokens.slice(1), useShell: isWin && executable.endsWith('.cmd') };
}

const SAFE_RUNTIME_HOST_VARS = ['PATH', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME', 'PYTHONUSERBASE'];

function buildRuntimeEnv(port, extraEnv = {}) {
  const base = minimalEnv();
  for (const key of SAFE_RUNTIME_HOST_VARS) {
    if (process.env[key]) base[key] = process.env[key];
  }
  const env = { ...base, HOST: '127.0.0.1', PORT: String(port), NODE_ENV: 'test' };
  for (const [k, v] of Object.entries(extraEnv)) {
    if (typeof v === 'string' && !/KEY|TOKEN|SECRET|PASSWORD/iu.test(k)) {
      env[k] = v;
    }
  }
  return env;
}

function killTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => {
      try { child.kill(); } catch { /* ignore fallback kill */ }
    });
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already exited */ }
}

async function waitForHealth({ url, healthPath, timeoutMs, signal, fetchImpl, exited }) {
  const deadline = Date.now() + timeoutMs;
  const target = new URL(healthPath || '/', url).toString();
  let lastError = '服务未就绪';
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('启动已取消');
    if (exited.done) throw new Error(`本机服务提前退出（code=${exited.code}）：${exited.stderr.slice(-400)}`);
    try {
      const res = await fetchImpl(target, { method: 'GET', signal });
      if (res.status >= 200 && res.status < 500) return res.status;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err?.message || '连接失败';
    }
    await new Promise(resolve => setTimeout(resolve, 120));
  }
  throw new Error(`本机 HTTP 服务启动超时（${timeoutMs}ms，最后状态：${lastError}）：${exited.stderr.slice(-400)}`);
}

/**
 * Controlled localhost HTTP process runtime for native-capable stacks and onboarded projects.
 * Exposes the same `{ url, port, runtimeMode, request(), stop() }` handle as `startWebRuntime`.
 * @param {any} options
 */
export async function startNativeHttpRuntime({
  workspace,
  startCommand,
  healthcheckPath = '/',
  portEnv = 'PORT',
  extraEnv = {},
  allowTrusted = false,
  timeoutMs = 20_000,
  requestTimeoutMs = 15_000,
  signal,
  fetchImpl = fetch,
} = {}) {
  const port = await reserveFreePort();
  const parsed = parseSafeStartCommand(startCommand, port, { allowTrusted });
  if (parsed.executable === 'python' || parsed.executable === 'python3') {
    const realPy = await installedPython();
    if (realPy) parsed.executable = realPy;
  }
  const env = buildRuntimeEnv(port, { ...extraEnv, [portEnv]: String(port) });
  const child = spawn(parsed.executable, parsed.args, {
    cwd: workspace,
    env,
    shell: parsed.useShell,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = { done: false, code: null, stderr: '' };
  const closed = new Promise(resolve => {
    child.once('close', code => {
      exited.done = true;
      exited.code = code;
      resolve();
    });
  });
  child.stderr?.on('data', chunk => {
    exited.stderr = (exited.stderr + String(chunk)).slice(-4096);
  });

  const url = `http://127.0.0.1:${port}`;
  let stopped = false;
  const stop = async () => {
    if (stopped) return { terminationConfirmed: true, sourceUnchanged: true };
    stopped = true;
    if (!exited.done) killTree(child);
    const confirmed = await Promise.race([
      closed.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 5000)),
    ]);
    return { terminationConfirmed: confirmed, sourceUnchanged: true };
  };

  try {
    await waitForHealth({ url, healthPath: healthcheckPath, timeoutMs, signal, fetchImpl, exited });
  } catch (err) {
    await stop();
    throw err;
  }

  return {
    url,
    port,
    runtimeMode: 'native-http',
    async request({ method = 'GET', path: reqPath = '/', headers = {}, body } = {}) {
      const target = new URL(reqPath, url).toString();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), requestTimeoutMs);
      try {
        const init = { method, headers: { ...headers }, signal: ctrl.signal };
        if (body !== undefined && body !== null && !['GET', 'HEAD'].includes(String(method).toUpperCase())) {
          if (typeof body === 'object' && !Buffer.isBuffer(body)) {
            init.body = JSON.stringify(body);
            if (!init.headers['content-type']) init.headers['content-type'] = 'application/json';
          } else {
            init.body = body;
          }
        }
        const res = await fetchImpl(target, init);
        const text = await res.text();
        return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body: text };
      } finally {
        clearTimeout(timer);
      }
    },
    stop,
  };
}
