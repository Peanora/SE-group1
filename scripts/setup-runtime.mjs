#!/usr/bin/env node
/**
 * One-click Dual-Mode Runtime Environment Checker & Docker Base Image Setup CLI.
 * Usage:
 *   node scripts/setup-runtime.mjs                 # Probe environment & show status
 *   node scripts/setup-runtime.mjs --build-images  # Build all Docker stack base images
 *   node scripts/setup-runtime.mjs --images node,python
 *   node scripts/setup-runtime.mjs --install-docker [--dry-run]
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  probeRuntimeEnvironment,
  setupDockerBaseImages,
  triggerDockerDesktopInstall,
} from '../lib/runtime/docker-environment.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const hasFlag = flag => args.includes(flag);

function readArgValue(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}

function printStatus(env) {
  console.log('\n=== Taskflow 双模式运行环境检测 ===');
  console.log(`平台: ${env.platform} | Node: ${env.nodeVersion}`);
  console.log(`[本机轻量模式] 状态: 已就绪 | 沙盒配置: ${env.nativeMode.sandboxConfigured ? '已配置' : '未配置'}`);
  console.log(`[Docker 模式]  安装: ${env.dockerMode.installed ? env.dockerMode.version : '未安装'} | 服务运行: ${env.dockerMode.daemonRunning ? '运行中' : '未运行'}`);
  console.log(`基础镜像就绪: ${env.dockerMode.readyImageCount}/${env.dockerMode.totalImageCount}`);
  for (const img of env.dockerMode.baseImages) {
    console.log(`  - ${img.id.padEnd(8)} ${img.tag.padEnd(32)} ${img.ready ? '[就绪]' : '[未构建]'}`);
  }
  if (!env.dockerMode.installed) {
    console.log(`\n一键安装命令:\n  ${env.dockerMode.installPlan.command}`);
    for (const note of env.dockerMode.installPlan.notes) console.log(`  * ${note}`);
  } else if (!env.dockerMode.daemonRunning) {
    console.log('\n提示: 请先启动 Docker Desktop，再运行 `npm run runtime:setup -- --build-images`。');
  }
  console.log('');
}

async function main() {
  const env = await probeRuntimeEnvironment();
  printStatus(env);

  if (hasFlag('--install-docker')) {
    const dryRun = hasFlag('--dry-run');
    const res = await triggerDockerDesktopInstall({ dryRun });
    console.log(res.message);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (hasFlag('--build-images') || readArgValue('--images')) {
    const raw = readArgValue('--images');
    const baseIds = raw ? raw.split(',').map(s => s.trim()).filter(Boolean) : null;
    const dataDir = process.env.DATA_DIR || path.join(ROOT, 'data');
    const res = await setupDockerBaseImages({
      dataDir,
      baseIds,
      onProgress: ev => console.log(`[runtime:setup] ${ev.message || `${ev.tag}: ${ev.status}`}`),
    });
    if (!res.ok) {
      console.error(`[runtime:setup] 失败: ${res.error || res.code}`);
      process.exitCode = 1;
      return;
    }
    console.log('[runtime:setup] 所有选定基础镜像已就绪。');
  }
}

await main();
