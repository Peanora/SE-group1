import { randomBytes } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runProcess } from './managed-process.mjs';
import { DOCKER_BASE_IMAGES } from '../stacks/catalog.mjs';
import { MAX_WEB_BODY, WEB_CSP, WebRuntimeError } from './web-protocol.mjs';

const DEFAULT_MEMORY = '1g';
const DEFAULT_CPUS = '2';
const DEFAULT_PIDS = '128';
export const DEFAULT_MAX_DOCKER_CONCURRENCY = 2;

function clampConcurrency(value, fallback = DEFAULT_MAX_DOCKER_CONCURRENCY) {
  const parsed = Math.floor(Number(value));
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(8, parsed);
}

/**
 * Abort-aware FIFO async semaphore used to bound concurrent Docker container executions
 * when multiple parallel Devs finish writing code simultaneously.
 */
export function createAsyncSemaphore(maxConcurrent = DEFAULT_MAX_DOCKER_CONCURRENCY) {
  let limit = clampConcurrency(maxConcurrent);
  let active = 0;
  let peakActive = 0;
  const waiters = [];

  function releaseOne() {
    active = Math.max(0, active - 1);
    while (active < limit && waiters.length) {
      const next = waiters.shift();
      if (next.cancelled) continue;
      active += 1;
      peakActive = Math.max(peakActive, active);
      next.resolve();
      return;
    }
  }

  function makeReleaser() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseOne();
    };
  }

  return {
    acquire(signal) {
      if (signal?.aborted) {
        return Promise.reject(signal.reason ?? new Error('docker_semaphore_aborted'));
      }
      if (active < limit) {
        active += 1;
        peakActive = Math.max(peakActive, active);
        return Promise.resolve(makeReleaser());
      }
      return new Promise((resolve, reject) => {
        const entry = { cancelled: false, resolve: null };
        const onAbort = () => {
          entry.cancelled = true;
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(signal.reason ?? new Error('docker_semaphore_aborted'));
        };
        entry.resolve = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve(makeReleaser());
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        waiters.push(entry);
      });
    },
    setLimit(nextLimit) {
      limit = clampConcurrency(nextLimit, limit);
      while (active < limit && waiters.length) {
        const next = waiters.shift();
        if (next.cancelled) continue;
        active += 1;
        peakActive = Math.max(peakActive, active);
        next.resolve();
      }
    },
    stats() {
      return { maxConcurrent: limit, active, queued: waiters.length, peakActive };
    },
  };
}

const dockerSemaphore = createAsyncSemaphore(
  clampConcurrency(process.env.TASKFLOW_MAX_DOCKER_CONCURRENCY, DEFAULT_MAX_DOCKER_CONCURRENCY),
);

export function setDockerConcurrencyLimit(limit) {
  dockerSemaphore.setLimit(limit);
}

export function getDockerConcurrencyStats() {
  return dockerSemaphore.stats();
}

function resolveImageTag(stack, explicitImage = null) {
  if (explicitImage) return explicitImage;
  const base = DOCKER_BASE_IMAGES[stack?.dockerBaseId];
  return base?.tag || 'node:22-alpine';
}

function normalizeDockerMountPath(absPath) {
  return path.resolve(absPath);
}

function buildSecurityFlags({ networkEnabled = false, readOnlyRoot = true, memory = DEFAULT_MEMORY, cpus = DEFAULT_CPUS, pids = DEFAULT_PIDS } = {}) {
  const flags = [
    '--rm',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    `--memory=${memory}`,
    `--cpus=${cpus}`,
    `--pids-limit=${pids}`,
  ];
  if (!networkEnabled) flags.push('--network=none');
  if (readOnlyRoot) {
    flags.push('--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=128m');
  }
  return flags;
}

function appendEnvFlags(args, env) {
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value !== null) args.push('-e', `${key}=${String(value)}`);
  }
}

export function buildDockerRunArgs({
  workspace,
  imageTag,
  command,
  env = {},
  networkEnabled = false,
  readOnlyRoot = true,
  writableWorkspace = false,
  publishPort = null,
  containerName = null,
  detached = false,
}) {
  const args = ['run'];
  if (detached) args.push('-d');
  if (containerName) args.push('--name', containerName);
  args.push(...buildSecurityFlags({ networkEnabled: networkEnabled || Boolean(publishPort), readOnlyRoot }));
  args.push('-v', `${normalizeDockerMountPath(workspace)}:/workspace:${writableWorkspace ? 'rw' : 'ro'}`, '-w', '/workspace');
  if (publishPort) args.push('-p', `127.0.0.1:0:${publishPort}`);
  appendEnvFlags(args, env);
  args.push(imageTag, 'sh', '-lc', command);
  return args;
}

function defaultRunCmd(executable, args, options) {
  return runProcess(executable, args, options);
}

/**
 * Run a one-shot command (build, syntax check, unit test, CLI test, package pack) inside Docker.
 */
async function acquireSemaphoreSlot(semaphore, signal) {
  return semaphore ? semaphore.acquire(signal) : () => {};
}

export async function runCommandInDocker(options) {
  const {
    workspace, stack, command, imageTag = null, env = {}, stdin = '',
    networkEnabled = false, readOnlyRoot = true, writableWorkspace = false,
    timeoutMs = 120_000, signal, runCmd = defaultRunCmd, semaphore = dockerSemaphore,
  } = options;
  const tag = resolveImageTag(stack, imageTag);
  const args = buildDockerRunArgs({
    workspace, imageTag: tag, command, env, networkEnabled, readOnlyRoot, writableWorkspace,
  });
  const release = await acquireSemaphoreSlot(semaphore, signal);
  const startedAt = Date.now();
  try {
    const res = await runCmd('docker', args, {
      cwd: workspace,
      env: process.env,
      input: stdin || undefined,
      timeoutMs,
      maxOutputBytes: 512 * 1024,
      signal,
    });
    return {
      ok: res.exitCode === 0 && res.terminationConfirmed !== false && !res.stopReason,
      exitCode: res.exitCode,
      stdout: res.stdout || '',
      stderr: res.stderr || '',
      durationMs: Date.now() - startedAt,
      terminationConfirmed: res.terminationConfirmed !== false,
      imageTag: tag,
    };
  } finally {
    release();
  }
}

/**
 * Controlled build phase: allows dependency install/build into workspace inside Docker before read-only execution.
 */
export async function buildWorkspaceInDocker({
  workspace,
  stack,
  imageTag = null,
  allowNetworkForInstall = true,
  timeoutMs = 240_000,
  signal,
  runCmd = defaultRunCmd,
}) {
  const steps = [];
  if (stack?.commands?.install) steps.push(stack.commands.install);
  if (stack?.commands?.build) steps.push(stack.commands.build);
  if (!steps.length) {
    return { ok: true, skipped: true, stdout: '', stderr: '', durationMs: 0 };
  }
  return runCommandInDocker({
    workspace,
    stack,
    imageTag,
    command: steps.join(' && '),
    networkEnabled: allowNetworkForInstall,
    readOnlyRoot: false,
    writableWorkspace: true,
    timeoutMs,
    signal,
    runCmd,
  });
}

function parseMappedHostPort(portOutput) {
  const match = /:(\d{2,5})\s*$/u.exec(String(portOutput || '').trim());
  if (!match) return null;
  const num = Number(match[1]);
  return num > 0 && num <= 65535 ? num : null;
}

async function waitForHealthcheck({ baseUrl, healthcheckPath, timeoutMs, signal, fetchImpl }) {
  const deadline = Date.now() + timeoutMs;
  const target = new URL(healthcheckPath || '/', baseUrl).href;
  let lastError = null;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    try {
      const res = await fetchImpl(target, { redirect: 'manual', signal: AbortSignal.timeout(2_500) });
      await res.body?.cancel();
      if (res.status >= 200 && res.status < 500) return { ok: true, status: res.status };
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err?.message || 'connection refused';
    }
    await delay(150, undefined, { signal });
  }
  return { ok: false, error: `容器服务未在 ${timeoutMs}ms 内就绪（${lastError || 'timeout'}）。` };
}

function createHostIsolationProxy({ targetBaseUrl, cookieNamespace, requestTimeoutMs, fetchImpl }) {
  const server = http.createServer(async (incoming, response) => {
    response.setHeader('Content-Security-Policy', WEB_CSP);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    try {
      const chunks = [];
      let total = 0;
      for await (const chunk of incoming) {
        total += chunk.length;
        if (total > MAX_WEB_BODY) throw new WebRuntimeError('body_limit', '请求正文超出上限。', 413);
        chunks.push(chunk);
      }
      const headers = { ...incoming.headers };
      delete headers.host;
      if (typeof headers.cookie === 'string') {
        const stripped = headers.cookie.split(';').map(s => s.trim())
          .filter(s => s.startsWith(cookieNamespace))
          .map(s => s.slice(cookieNamespace.length));
        if (stripped.length) headers.cookie = stripped.join('; ');
        else delete headers.cookie;
      }
      const method = incoming.method || 'GET';
      const upstream = await fetchImpl(new URL(incoming.url || '/', targetBaseUrl), {
        method,
        headers,
        body: ['GET', 'HEAD'].includes(method) ? undefined : Buffer.concat(chunks),
        redirect: 'manual',
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      const outHeaders = {};
      upstream.headers.forEach((v, k) => {
        if (k.toLowerCase() === 'transfer-encoding') return;
        outHeaders[k] = v;
      });
      const setCookies = typeof upstream.headers.getSetCookie === 'function' ? upstream.headers.getSetCookie() : [];
      if (setCookies.length) {
        outHeaders['set-cookie'] = setCookies.map(c => `${cookieNamespace}${c.trimStart()}`);
      }
      const bodyBuf = Buffer.from(await upstream.arrayBuffer());
      outHeaders['content-length'] = String(bodyBuf.length);
      response.writeHead(upstream.status, outHeaders);
      response.end(method === 'HEAD' ? undefined : bodyBuf);
    } catch (err) {
      const status = err instanceof WebRuntimeError ? err.statusCode : 502;
      const body = Buffer.from(JSON.stringify({ error: err?.message || '容器请求转发失败。' }));
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
      response.end(body);
    }
  });
  return server;
}

function httpRequestPayload(method, headers, body) {
  const json = body !== null && typeof body === 'object'
    && (Array.isArray(body) || Object.getPrototypeOf(body) === Object.prototype);
  const requestHeaders = new Headers(headers);
  if (json && !requestHeaders.has('content-type')) requestHeaders.set('content-type', 'application/json');
  return { headers: requestHeaders, body: ['GET', 'HEAD'].includes(method) ? undefined : json ? JSON.stringify(body) : body };
}

function createDockerRequestClient(targetBaseUrl, requestTimeoutMs, fetchImpl) {
  return async ({ method = 'GET', path: reqPath = '/', headers = {}, body = '' } = {}) => {
    const target = new URL(reqPath, targetBaseUrl);
    if (target.origin !== new URL(targetBaseUrl).origin) throw new Error('Expected a relative application request.');
    const res = await fetchImpl(target, {
      method,
      ...httpRequestPayload(method, headers, body),
      redirect: 'manual',
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const outHeaders = {};
    res.headers.forEach((v, k) => { outHeaders[k.toLowerCase()] = v; });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    if (setCookies.length) outHeaders['set-cookie'] = setCookies;
    return { status: res.status, headers: outHeaders, body: buf };
  };
}

async function resolveContainerTarget({ containerName, containerPort, workspace, stack, timeoutMs, signal, runCmd, fetchImpl }) {
  const portRes = await runCmd('docker', ['port', containerName, `${containerPort}/tcp`], {
    cwd: workspace, env: process.env, timeoutMs: 5_000, signal,
  });
  const hostPort = parseMappedHostPort(portRes.stdout);
  if (!hostPort) throw new WebRuntimeError('docker_port_failed', '容器未暴露有效的本地回环端口。', 503);
  const targetBaseUrl = `http://127.0.0.1:${hostPort}`;
  const ready = await waitForHealthcheck({
    baseUrl: targetBaseUrl,
    healthcheckPath: stack?.commands?.healthcheckPath || '/',
    timeoutMs,
    signal,
    fetchImpl,
  });
  if (!ready.ok) throw new WebRuntimeError('docker_healthcheck_failed', ready.error, 503);
  return targetBaseUrl;
}

/**
 * Start a containerized HTTP application behind Taskflow's host isolation proxy.
 * Exposes the exact same surface (`url`, `request()`, `stop()`) as `startWebRuntime`.
 */
async function launchDetachedContainer({ workspace, runArgs, runCmd, signal, semaphore }) {
  const release = await acquireSemaphoreSlot(semaphore, signal);
  let started;
  try {
    started = await runCmd('docker', runArgs, { cwd: workspace, env: process.env, timeoutMs: 20_000, signal });
  } catch (err) {
    release();
    throw err;
  }
  if (started.exitCode !== 0) {
    release();
    throw new WebRuntimeError('docker_start_failed', `无法启动容器应用：${started.stderr || started.stdout || started.exitCode}`, 503);
  }
  return release;
}

export async function startDockerHttpRuntime(options) {
  const {
    workspace, stack, imageTag = null, timeoutMs = 30_000, requestTimeoutMs = 15_000,
    signal, runCmd = defaultRunCmd, fetchImpl = fetch, semaphore = dockerSemaphore,
  } = options;
  const cmds = stack?.commands ?? {};
  const containerPort = cmds.defaultPort || 3000;
  const containerName = `tf-${randomBytes(8).toString('hex')}`;
  const tag = resolveImageTag(stack, imageTag);
  const env = { [cmds.portEnv || 'PORT']: String(containerPort), DATABASE_PATH: '/tmp/app.sqlite', NODE_ENV: 'production' };
  const runArgs = buildDockerRunArgs({
    workspace, imageTag: tag, command: cmds.start || 'npm start', env,
    networkEnabled: true, readOnlyRoot: true, writableWorkspace: false,
    publishPort: containerPort, containerName, detached: true,
  });

  const release = await launchDetachedContainer({ workspace, runArgs, runCmd, signal, semaphore });

  const stopContainer = async () => {
    try {
      const result = await runCmd('docker', ['rm', '-f', containerName], { cwd: workspace, env: process.env, timeoutMs: 8_000 });
      return result.exitCode === 0 && result.terminationConfirmed !== false && !result.stopReason;
    } catch {
      return false;
    } finally {
      release();
    }
  };

  try {
    const targetBaseUrl = await resolveContainerTarget({ containerName, containerPort, workspace, stack, timeoutMs, signal, runCmd, fetchImpl });
    const cookieNamespace = `tf_${randomBytes(16).toString('hex')}_`;
    const proxy = createHostIsolationProxy({ targetBaseUrl, cookieNamespace, requestTimeoutMs, fetchImpl });
    await new Promise((resolve, reject) => {
      proxy.once('error', reject);
      proxy.listen(0, '127.0.0.1', () => resolve());
    });
    const proxyUrl = `http://localhost:${proxy.address().port}`;
    let stopping;
    async function shutdown() {
      const closed = await new Promise(resolve => proxy.close(error => resolve(!error)));
      const removed = await stopContainer();
      return { terminationConfirmed: closed && removed, sourceUnchanged: true };
    }

    return {
      url: proxyUrl,
      runtimeMode: 'docker',
      containerName,
      imageTag: tag,
      request: createDockerRequestClient(targetBaseUrl, requestTimeoutMs, fetchImpl),
      stop() {
        stopping ??= shutdown();
        return stopping;
      },
    };
  } catch (err) {
    await stopContainer();
    throw err;
  }
}
