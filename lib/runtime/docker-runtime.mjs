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
export async function runCommandInDocker({
  workspace,
  stack,
  command,
  imageTag = null,
  env = {},
  stdin = '',
  networkEnabled = false,
  readOnlyRoot = true,
  writableWorkspace = false,
  timeoutMs = 120_000,
  signal,
  runCmd = defaultRunCmd,
}) {
  const tag = resolveImageTag(stack, imageTag);
  const args = buildDockerRunArgs({
    workspace,
    imageTag: tag,
    command,
    env,
    networkEnabled,
    readOnlyRoot,
    writableWorkspace,
  });
  const startedAt = Date.now();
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

function createDockerRequestClient(targetBaseUrl, requestTimeoutMs, fetchImpl) {
  return async ({ method = 'GET', path: reqPath = '/', headers = {}, body = '' } = {}) => {
    const res = await fetchImpl(new URL(reqPath, targetBaseUrl), {
      method,
      headers,
      body: ['GET', 'HEAD'].includes(method) ? undefined : body,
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
export async function startDockerHttpRuntime({
  workspace,
  stack,
  imageTag = null,
  timeoutMs = 30_000,
  requestTimeoutMs = 15_000,
  signal,
  runCmd = defaultRunCmd,
  fetchImpl = fetch,
}) {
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

  const started = await runCmd('docker', runArgs, { cwd: workspace, env: process.env, timeoutMs: 20_000, signal });
  if (started.exitCode !== 0) {
    throw new WebRuntimeError('docker_start_failed', `无法启动容器应用：${started.stderr || started.stdout || started.exitCode}`, 503);
  }

  const stopContainer = async () => {
    await runCmd('docker', ['rm', '-f', containerName], { cwd: workspace, env: process.env, timeoutMs: 8_000 }).catch(() => {});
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
    let stopped = false;

    return {
      url: proxyUrl,
      runtimeMode: 'docker',
      containerName,
      imageTag: tag,
      request: createDockerRequestClient(targetBaseUrl, requestTimeoutMs, fetchImpl),
      async stop() {
        if (stopped) return { terminationConfirmed: true, sourceUnchanged: true };
        stopped = true;
        await new Promise(resolve => proxy.close(() => resolve()));
        await stopContainer();
        return { terminationConfirmed: true, sourceUnchanged: true };
      },
    };
  } catch (err) {
    await stopContainer();
    throw err;
  }
}
