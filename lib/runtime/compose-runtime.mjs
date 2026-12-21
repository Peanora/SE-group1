import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runProcess } from './managed-process.mjs';
import { WebRuntimeError } from './web-protocol.mjs';
import { validateAndNormalizeComposeConfig } from './compose-policy.mjs';

const MAX_RESPONSE_BODY_BYTES = 4 * 1024 * 1024;

function defaultRunCmd(executable, args, options) {
  return runProcess(executable, args, options);
}

function parseMappedHostPort(output) {
  const match = /:(\d{2,5})\s*$/u.exec(String(output || '').trim());
  if (!match) return null;
  const port = Number(match[1]);
  return port > 0 && port <= 65535 ? port : null;
}

async function waitForServiceHealth({ service, baseUrl, healthcheckPath, timeoutMs, signal, fetchImpl }) {
  const deadline = Date.now() + timeoutMs;
  const target = new URL(healthcheckPath || '/', baseUrl).href;
  let lastError = 'timeout';
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    try {
      const res = await fetchImpl(target, { redirect: 'manual', signal: AbortSignal.timeout(2_500) });
      await res.body?.cancel();
      if (res.status >= 200 && res.status < 500) {
        return { ok: true, service, status: res.status };
      }
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err?.message || 'connection refused';
    }
    await delay(120, undefined, { signal });
  }
  return { ok: false, service, error: `服务 ${service} 未在 ${timeoutMs}ms 内就绪（${lastError}）。` };
}

function resolveComposeRequestUrl(endpoint, reqPath) {
  const clean = String(reqPath || '/');
  if (!clean.startsWith('/') || clean.startsWith('//') || /^https?:/iu.test(clean)) {
    throw new WebRuntimeError('invalid_path', '多服务请求仅允许使用相对路径。', 400);
  }
  const target = new URL(clean, endpoint.url);
  if (target.origin !== new URL(endpoint.url).origin) {
    throw new WebRuntimeError('invalid_origin', '拒绝跨源请求。', 403);
  }
  return target;
}

function buildFetchPayload(method, rawHeaders, rawBody) {
  const isJson = rawBody !== null && typeof rawBody === 'object'
    && (Array.isArray(rawBody) || Object.getPrototypeOf(rawBody) === Object.prototype);
  const headers = new Headers(rawHeaders || {});
  if (isJson && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const body = ['GET', 'HEAD'].includes(method) ? undefined : isJson ? JSON.stringify(rawBody) : rawBody;
  return { headers, body };
}

function createMultiServiceRequester({ services, primaryService, requestTimeoutMs, fetchImpl }) {
  return async (req = {}, options = {}) => {
    const serviceName = String(options.service || primaryService || '');
    const endpoint = services[serviceName];
    if (!endpoint?.url) throw new WebRuntimeError('unknown_service', `未在当前受控运行时登记服务：${serviceName}`, 404);
    const target = resolveComposeRequestUrl(endpoint, req.path);
    const method = String(req.method || 'GET').toUpperCase();
    const { headers, body } = buildFetchPayload(method, req.headers, req.body);

    const started = performance.now();
    const res = await fetchImpl(target, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(requestTimeoutMs) });
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_RESPONSE_BODY_BYTES) throw new WebRuntimeError('body_limit', '多服务响应超过单次正文上限。', 502);
    const outHeaders = {};
    res.headers.forEach((v, k) => { outHeaders[k.toLowerCase()] = v; });
    return {
      status: res.status, headers: outHeaders, body: buf, service: serviceName,
      timing: { serviceMs: Number((performance.now() - started).toFixed(2)), queueWaitMs: 0 },
    };
  };
}

async function resolveMappedServices({ serviceNames, exposedPorts, resolvedPrimary, primaryPort, composeBaseArgs, workspace, signal, runCmd }) {
  const services = {};
  for (const svcName of serviceNames) {
    const targetPort = svcName === resolvedPrimary && primaryPort ? primaryPort : (exposedPorts[svcName] || [])[0];
    if (!targetPort) {
      services[svcName] = { service: svcName, containerPort: null, hostPort: null, url: null };
      continue;
    }
    const portRes = await runCmd('docker', [...composeBaseArgs, 'port', svcName, String(targetPort)], { cwd: workspace, env: process.env, timeoutMs: 8_000, signal });
    const hostPort = parseMappedHostPort(portRes.stdout);
    if (!hostPort) throw new WebRuntimeError('compose_port_failed', `服务 ${svcName}:${targetPort} 未分配有效本地回环端口。`, 503);
    services[svcName] = { service: svcName, containerPort: targetPort, hostPort, url: `http://127.0.0.1:${hostPort}` };
  }
  if (!services[resolvedPrimary]?.url) throw new WebRuntimeError('compose_primary_port_missing', `主服务 ${resolvedPrimary} 未暴露可访问端口。`, 503);
  return services;
}

async function runDeclaredHealthchecks({ healthchecks, resolvedPrimary, services, startupTimeoutMs, signal, fetchImpl }) {
  const checks = Array.isArray(healthchecks) && healthchecks.length ? healthchecks : [{ service: resolvedPrimary, path: '/' }];
  for (const hc of checks) {
    const ep = services[hc.service];
    if (!ep?.url) throw new WebRuntimeError('compose_healthcheck_service_missing', `健康检查目标服务无有效端口：${hc.service}`, 503);
    const ready = await waitForServiceHealth({ service: hc.service, baseUrl: ep.url, healthcheckPath: hc.path || '/', timeoutMs: startupTimeoutMs, signal, fetchImpl });
    if (!ready.ok) throw new WebRuntimeError('compose_healthcheck_failed', ready.error, 503);
  }
}

function buildComposeLifecycle({ composeBaseArgs, workspace, controlDir, projectName, policyDigest, runCmd }) {
  let stoppedPromise = null;
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const stop = () => (stoppedPromise ??= (async () => {
    let downOk = false;
    try {
      const res = await runCmd('docker', [...composeBaseArgs, 'down', '-v', '--remove-orphans'], { cwd: workspace, env: process.env, timeoutMs: 20_000 });
      downOk = res.exitCode === 0 && res.terminationConfirmed !== false && !res.stopReason;
    } catch { downOk = false; }
    finally { await rm(controlDir, { recursive: true, force: true }).catch(() => {}); }
    const receipt = { terminationConfirmed: downOk, projectName, policyDigest, cleanedResources: downOk };
    resolveDone(receipt);
    return receipt;
  })());
  return { stop, done };
}

function createComposeLogsReader({ composeBaseArgs, services, workspace, runCmd }) {
  return async ({ service = null, tail = 200 } = {}) => {
    const args = [...composeBaseArgs, 'logs', '--no-color', `--tail=${Math.max(1, Math.min(2000, Number(tail) || 200))}`];
    if (service && services[service]) args.push(service);
    const out = await runCmd('docker', args, { cwd: workspace, env: process.env, timeoutMs: 10_000, maxOutputBytes: 512 * 1024 });
    return { ok: out.exitCode === 0, stdout: out.stdout || '', stderr: out.stderr || '' };
  };
}

async function prepareComposeContext(options) {
  const { workspace, rawConfig, primaryService } = options;
  if (!workspace || !path.isAbsolute(workspace)) {
    throw new WebRuntimeError('invalid_workspace', 'Compose 运行时要求提供绝对工作区路径。', 400);
  }
  const prefix = String(options.projectPrefix || 'tf').replace(/[^a-z0-9_-]/giu, '').toLowerCase() || 'tf';
  const projectName = `${prefix}-${randomBytes(6).toString('hex')}`;
  const { normalized, exposedPorts, policyDigest } = validateAndNormalizeComposeConfig({
    rawConfig, workspaceRoot: workspace, projectName, allowEnvInterpolation: Boolean(options.allowEnvInterpolation),
  });
  const serviceNames = Object.keys(normalized.services);
  const resolvedPrimary = primaryService && normalized.services[primaryService] ? primaryService : serviceNames[0];
  if (!resolvedPrimary) throw new WebRuntimeError('invalid_compose', 'Compose 配置未包含可用主服务。', 400);

  const controlDir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-compose-'));
  const normalizedFile = path.join(controlDir, 'docker-compose.taskflow.json');
  await writeFile(normalizedFile, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  return {
    projectName, exposedPorts, policyDigest, serviceNames, resolvedPrimary, controlDir,
    composeBaseArgs: ['compose', '-p', projectName, '-f', normalizedFile],
  };
}

async function bootComposeStack({ composeBaseArgs, workspace, startupTimeoutMs, signal, runCmd }) {
  const cfgCheck = await runCmd('docker', [...composeBaseArgs, 'config', '--quiet'], { cwd: workspace, env: process.env, timeoutMs: 15_000, signal });
  if (cfgCheck.exitCode !== 0) {
    throw new WebRuntimeError('compose_config_invalid', `Compose 配置校验失败：${cfgCheck.stderr || cfgCheck.stdout}`, 503);
  }
  const upRes = await runCmd('docker', [...composeBaseArgs, 'up', '-d'], { cwd: workspace, env: process.env, timeoutMs: startupTimeoutMs, signal });
  if (upRes.exitCode !== 0) {
    throw new WebRuntimeError('compose_start_failed', `无法启动 Compose 多服务栈：${upRes.stderr || upRes.stdout}`, 503);
  }
}

export async function startComposeRuntime(options = {}) {
  const { workspace, primaryPort = null, healthchecks = [], signal } = options;
  const startupTimeoutMs = options.startupTimeoutMs ?? 60_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  const runCmd = options.runCmd || defaultRunCmd;
  const fetchImpl = options.fetchImpl || fetch;
  const ctx = await prepareComposeContext(options);
  const { stop, done } = buildComposeLifecycle({
    composeBaseArgs: ctx.composeBaseArgs, workspace, controlDir: ctx.controlDir,
    projectName: ctx.projectName, policyDigest: ctx.policyDigest, runCmd,
  });

  try {
    await bootComposeStack({ composeBaseArgs: ctx.composeBaseArgs, workspace, startupTimeoutMs, signal, runCmd });
    const services = await resolveMappedServices({
      serviceNames: ctx.serviceNames, exposedPorts: ctx.exposedPorts, resolvedPrimary: ctx.resolvedPrimary,
      primaryPort, composeBaseArgs: ctx.composeBaseArgs, workspace, signal, runCmd,
    });
    await runDeclaredHealthchecks({ healthchecks, resolvedPrimary: ctx.resolvedPrimary, services, startupTimeoutMs, signal, fetchImpl });

    return {
      url: services[ctx.resolvedPrimary].url, runtimeMode: 'docker-compose',
      projectName: ctx.projectName, policyDigest: ctx.policyDigest, primaryService: ctx.resolvedPrimary, services,
      request: createMultiServiceRequester({ services, primaryService: ctx.resolvedPrimary, requestTimeoutMs, fetchImpl }),
      logs: createComposeLogsReader({ composeBaseArgs: ctx.composeBaseArgs, services, workspace, runCmd }),
      stop, done,
    };
  } catch (err) {
    await stop();
    throw err;
  }
}
