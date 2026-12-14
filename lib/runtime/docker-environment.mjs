import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from './managed-process.mjs';
import { defaultSandboxExecutable, isSupportedSandboxPlatform } from './sandbox-platform.mjs';
import { DOCKER_BASE_IMAGES } from '../stacks/catalog.mjs';

function defaultRunCmd(command, args, opts = {}) {
  return runProcess(command, args, {
    cwd: opts.cwd || process.cwd(),
    env: opts.env || process.env,
    timeoutMs: opts.timeoutMs ?? 15_000,
    maxOutputBytes: opts.maxOutputBytes ?? 256 * 1024,
    signal: opts.signal,
  });
}

function parseVersionLine(stdout) {
  return String(stdout || '').trim().split(/\r?\n/u)[0]?.trim() || '';
}

export function getDockerInstallPlan(platform = process.platform) {
  if (platform === 'win32') {
    return {
      platform: 'win32',
      automatedTriggerAvailable: true,
      command: 'winget install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements',
      executable: 'winget',
      args: ['install', '-e', '--id', 'Docker.DockerDesktop', '--accept-package-agreements', '--accept-source-agreements'],
      requiresManualApproval: true,
      notes: [
        '首次安装会触发 Windows UAC 管理员确认，并需要启用 WSL2 / 虚拟机平台（可能需要重启一次电脑）。',
        '安装完成后启动 Docker Desktop，即可在 Taskflow 一键拉齐所有多语言基础镜像。',
        '未安装 Docker 前，免 Docker 本机模式（零依赖 Node Web、Node CLI、npm SDK、Edge 插件、Canvas 小游戏）仍可直接使用。',
      ],
    };
  }
  if (platform === 'darwin') {
    return {
      platform: 'darwin',
      automatedTriggerAvailable: true,
      command: 'brew install --cask docker',
      executable: 'brew',
      args: ['install', '--cask', 'docker'],
      requiresManualApproval: true,
      notes: [
        '安装完成后请从 Applications 启动一次 Docker Desktop 完成权限初始化。',
      ],
    };
  }
  return {
    platform,
    automatedTriggerAvailable: false,
    command: 'curl -fsSL https://get.docker.com | sh',
    executable: null,
    args: [],
    requiresManualApproval: true,
    notes: ['请按 Linux 发行版官方文档安装 Docker Engine 并将当前用户加入 docker 用户组。'],
  };
}

async function probeImageStatuses(runCmd, daemonRunning) {
  const images = Object.values(DOCKER_BASE_IMAGES);
  if (!daemonRunning) {
    return images.map(img => ({
      id: img.id,
      tag: img.tag,
      upstream: img.upstream,
      label: img.label,
      ready: false,
      imageId: null,
    }));
  }
  const results = [];
  for (const img of images) {
    const res = await runCmd('docker', ['image', 'inspect', '--format', '{{.Id}}', img.tag], { timeoutMs: 8_000 })
      .catch(() => ({ exitCode: 1, stdout: '' }));
    const ok = res.exitCode === 0 && Boolean(String(res.stdout || '').trim());
    results.push({
      id: img.id,
      tag: img.tag,
      upstream: img.upstream,
      label: img.label,
      ready: ok,
      imageId: ok ? parseVersionLine(res.stdout).slice(0, 24) : null,
    });
  }
  return results;
}

export async function probeRuntimeEnvironment({ runCmd = defaultRunCmd, platform = process.platform } = {}) {
  const nativeSandboxExe = defaultSandboxExecutable();
  const dockerVersionRes = await runCmd('docker', ['--version'], { timeoutMs: 6_000 })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  const dockerInstalled = dockerVersionRes.exitCode === 0 && Boolean(parseVersionLine(dockerVersionRes.stdout));
  const dockerVersion = dockerInstalled ? parseVersionLine(dockerVersionRes.stdout) : null;

  let dockerDaemonRunning = false;
  let dockerError = null;
  if (dockerInstalled) {
    const infoRes = await runCmd('docker', ['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 8_000 })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: 'Docker daemon unavailable' }));
    dockerDaemonRunning = infoRes.exitCode === 0 && Boolean(parseVersionLine(infoRes.stdout));
    if (!dockerDaemonRunning) {
      dockerError = parseVersionLine(infoRes.stderr || infoRes.stdout) || 'Docker Desktop 已安装但未启动。';
    }
  }

  let wingetAvailable = false;
  if (platform === 'win32') {
    const wingetRes = await runCmd('winget', ['--version'], { timeoutMs: 5_000 })
      .catch(() => ({ exitCode: 1, stdout: '' }));
    wingetAvailable = wingetRes.exitCode === 0;
  }

  const baseImages = await probeImageStatuses(runCmd, dockerDaemonRunning);
  const readyImageCount = baseImages.filter(i => i.ready).length;
  const dualModeStatus = dockerDaemonRunning
    ? 'docker_ready'
    : (dockerInstalled ? 'native_only_docker_stopped' : 'native_only_docker_missing');

  return {
    checkedAt: new Date().toISOString(),
    platform,
    nodeVersion: process.version,
    dualModeStatus,
    nativeMode: {
      ready: true,
      sandboxSupported: isSupportedSandboxPlatform(),
      sandboxConfigured: Boolean(nativeSandboxExe),
      description: '零 Docker 轻量本机模式：已就绪，可直接运行零依赖 Node Web、Node CLI、npm SDK、Edge 插件与 Canvas 小游戏。',
    },
    dockerMode: {
      installed: dockerInstalled,
      version: dockerVersion,
      daemonRunning: dockerDaemonRunning,
      error: dockerError,
      wingetAvailable,
      readyImageCount,
      totalImageCount: baseImages.length,
      baseImages,
      installPlan: getDockerInstallPlan(platform),
    },
  };
}

function checkDockerReady(env) {
  if (!env.dockerMode.installed) {
    return {
      ok: false,
      code: 'docker_not_installed',
      error: '本机尚未安装 Docker Desktop。请先运行安装引导或执行 winget 命令。',
      installPlan: env.dockerMode.installPlan,
      results: [],
    };
  }
  if (!env.dockerMode.daemonRunning) {
    return {
      ok: false,
      code: 'docker_daemon_stopped',
      error: 'Docker 已安装但后台服务未启动。请先打开 Docker Desktop 等待就绪后再重试。',
      installPlan: env.dockerMode.installPlan,
      results: [],
    };
  }
  return null;
}

async function buildSingleBaseImage({ img, root, onProgress, runCmd, signal }) {
  signal?.throwIfAborted();
  onProgress({ imageId: img.id, tag: img.tag, status: 'building', message: `正在准备 ${img.label} (${img.tag})…` });
  const ctxDir = path.join(root, img.id);
  await mkdir(ctxDir, { recursive: true });
  await writeFile(path.join(ctxDir, 'Dockerfile'), img.dockerfile, 'utf8');
  const startedAt = Date.now();
  const res = await runCmd('docker', ['build', '-t', img.tag, ctxDir], {
    cwd: ctxDir,
    timeoutMs: 600_000,
    maxOutputBytes: 512 * 1024,
    signal,
  }).catch(err => ({ exitCode: 1, stdout: '', stderr: err?.message || 'docker build failed' }));
  const ok = res.exitCode === 0;
  const item = {
    id: img.id,
    tag: img.tag,
    label: img.label,
    ok,
    durationMs: Date.now() - startedAt,
    error: ok ? null : parseVersionLine(res.stderr || res.stdout) || '镜像构建失败。',
  };
  onProgress({ imageId: img.id, tag: img.tag, status: ok ? 'ready' : 'failed', ...item });
  return item;
}

/**
 * @param {{ dataDir?: string|null, baseIds?: string[]|null, onProgress?: (ev: Record<string, unknown>) => void, runCmd?: typeof defaultRunCmd, signal?: AbortSignal|null }} [opts]
 */
export async function setupDockerBaseImages({
  dataDir = null,
  baseIds = null,
  onProgress = () => {},
  runCmd = defaultRunCmd,
  signal = null,
} = {}) {
  const env = await probeRuntimeEnvironment({ runCmd });
  const blocker = checkDockerReady(env);
  if (blocker) return blocker;

  const allImages = Object.values(DOCKER_BASE_IMAGES);
  const selected = Array.isArray(baseIds) && baseIds.length
    ? allImages.filter(img => baseIds.includes(img.id))
    : allImages;
  if (!selected.length) {
    return { ok: false, code: 'invalid_base_ids', error: '未匹配到有效的基础镜像标识。', results: [] };
  }

  const root = path.join(path.resolve(dataDir || process.cwd()), 'runtime-images');
  await mkdir(root, { recursive: true });
  const results = [];
  for (const img of selected) {
    results.push(await buildSingleBaseImage({ img, root, onProgress, runCmd, signal }));
  }

  const allOk = results.every(item => item.ok);
  return {
    ok: allOk,
    code: allOk ? 'ready' : 'partial_failure',
    results,
    environment: await probeRuntimeEnvironment({ runCmd }),
  };
}

export async function triggerDockerDesktopInstall({ dryRun = false, runCmd = defaultRunCmd, platform = process.platform } = {}) {
  const plan = getDockerInstallPlan(platform);
  if (!plan.automatedTriggerAvailable || !plan.executable) {
    return { ok: false, triggered: false, plan, message: '当前平台请按说明手动执行安装命令。' };
  }
  if (dryRun) {
    return { ok: true, triggered: false, dryRun: true, plan, message: `将执行：${plan.command}` };
  }
  const res = await runCmd(plan.executable, plan.args, { timeoutMs: 300_000, maxOutputBytes: 256 * 1024 })
    .catch(err => ({ exitCode: 1, stdout: '', stderr: err?.message || 'install failed' }));
  return {
    ok: res.exitCode === 0,
    triggered: true,
    exitCode: res.exitCode,
    plan,
    output: String(res.stdout || res.stderr || '').slice(0, 4000),
    message: res.exitCode === 0
      ? 'Docker Desktop 安装命令已完成，请启动 Docker Desktop（如提示请重启电脑）。'
      : '安装命令返回非零状态，请查看输出或手动以管理员身份运行安装命令。',
  };
}
