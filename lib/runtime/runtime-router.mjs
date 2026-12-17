/**
 * Dual-mode runtime dispatcher (Native lightweight mode <-> Docker sandbox mode).
 * Keeps legacy `node-zero-dep-web` 100% on `startWebRuntime` while seamlessly
 * routing multi-stack HTTP, static web, CLI, package, and browser-extension workloads.
 */

import { startWebRuntime } from './web-runtime.mjs';
import { startDockerHttpRuntime, buildWorkspaceInDocker, runCommandInDocker } from './docker-runtime.mjs';
import { startStaticWebRuntime } from './static-web-runtime.mjs';
import { startNativeHttpRuntime } from './native-http-runtime.mjs';
import { probeRuntimeEnvironment } from './docker-environment.mjs';
import { resolveProjectProfile } from '../stacks/registry.mjs';

export async function assertRuntimeReadyForProfile(profile, { runCmd } = {}) {
  const resolved = profile?.stack ? profile : resolveProjectProfile(profile);
  if (resolved.effectiveRuntimeMode === 'native') {
    return { ready: true, mode: 'native', profile: resolved };
  }
  const env = await probeRuntimeEnvironment({ runCmd });
  if (!env.dockerMode.installed) {
    throw new Error(`当前项目技术栈「${resolved.stack.name}」需要 Docker 容器沙盒。请先运行 npm run runtime:setup 或在工作台「运行环境」中安装 Docker Desktop。`);
  }
  if (!env.dockerMode.daemonRunning) {
    throw new Error(`Docker 已安装但未启动，无法运行「${resolved.stack.name}」。请先打开 Docker Desktop。`);
  }
  return { ready: true, mode: 'docker', profile: resolved, environment: env };
}

async function ensureDockerBuilt(resolved, workspace, signal, runCmd) {
  await assertRuntimeReadyForProfile(resolved, { runCmd });
  const built = await buildWorkspaceInDocker({ workspace, stack: resolved.stack, signal, runCmd });
  if (!built.ok) {
    throw new Error(`容器构建失败：${built.stderr || built.stdout || built.exitCode}`);
  }
}

async function startHttpProcessAdapter(resolved, opts) {
  const { workspace, timeoutMs, requestTimeoutMs, signal, runCmd, fetchImpl } = opts;
  const commands = resolved.commands || {};
  if (resolved.effectiveRuntimeMode === 'native' && resolved.stack.supportsNative) {
    return startNativeHttpRuntime({
      workspace,
      startCommand: commands.start,
      healthcheckPath: commands.healthcheckPath || '/',
      portEnv: commands.portEnv || 'PORT',
      timeoutMs,
      requestTimeoutMs,
      signal,
      fetchImpl,
    });
  }
  if (resolved.effectiveRuntimeMode !== 'docker') {
    throw new Error(`技术栈「${resolved.stack.name}」在独立 HTTP 模式下请启用 Docker 容器模式运行。`);
  }
  await ensureDockerBuilt(resolved, workspace, signal, runCmd);
  return startDockerHttpRuntime({ workspace, stack: resolved.stack, timeoutMs, requestTimeoutMs, signal, runCmd, fetchImpl });
}

/**
 * Start a runtime handle for HTTP / browser verification or live preview.
 */
export async function startRuntimeForProfile(opts = {}) {
  const {
    profile, workspace, executable, nodeExecutable = process.execPath,
    signal, timeoutMs = 30_000, requestTimeoutMs = 15_000, onEvent = () => {}, runCmd,
  } = opts;
  const resolved = profile && profile.stack ? profile : resolveProjectProfile(profile);
  if (resolved.isLegacyNodeWeb) {
    return startWebRuntime({ workspace, executable, nodeExecutable, signal, timeoutMs, requestTimeoutMs, onEvent });
  }
  if (resolved.runtimeAdapter === 'static-web') {
    if (resolved.effectiveRuntimeMode === 'docker') await ensureDockerBuilt(resolved, workspace, signal, runCmd);
    const staticDir = (resolved.commands && resolved.commands.staticDir) || 'public';
    return startStaticWebRuntime({ workspace, staticDir });
  }
  if (resolved.runtimeAdapter === 'http-process') {
    return startHttpProcessAdapter(resolved, { ...opts, timeoutMs, requestTimeoutMs });
  }
  throw new Error(`应用形态「${resolved.archetype.name}」不使用 HTTP 监听运行器，请通过对应契约引擎执行验收。`);
}

export { buildWorkspaceInDocker, runCommandInDocker };
