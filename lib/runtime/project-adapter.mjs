import path from 'node:path';
import { runProcess } from './managed-process.mjs';
import { startRuntimeForProfile } from './runtime-router.mjs';
import { startStaticWebRuntime } from './static-web-runtime.mjs';
import { startNativeHttpRuntime } from './native-http-runtime.mjs';
import { installedPython } from './python-installation.mjs';
import { parseTrustedCustomCommand } from './command-trust.mjs';
import { runMcpVerifiers } from './mcp-verifier.mjs';
import { onboardProject } from './project-onboarder.mjs';
import { normalizeProjectManifest } from './project-manifest.mjs';
import { parseVerifyCommand } from '../agentic/workflow/brownfield-verification.mjs';

async function resolveControlledExec(parsed) {
  if (parsed.useShell && process.platform === 'win32') {
    return { exe: process.env.ComSpec || 'cmd.exe', args: ['/d', '/c', parsed.executable, ...parsed.args] };
  }
  if (/^python3?(?:\.exe)?$/iu.test(parsed.executable)) {
    const py = await installedPython().catch(() => null);
    if (py) return { exe: py, args: parsed.args };
  }
  return { exe: parsed.executable, args: parsed.args };
}

async function parseCommandForExecution(command, trustedApproved) {
  const parsed = parseVerifyCommand(command);
  if (parsed.ok) return parsed;
  if (!trustedApproved) return parsed;
  return parseTrustedCustomCommand(command);
}

export async function execControlledCommand(workspace, command, { runCommand, signal, timeoutMs = 60_000, trustedApproved = false } = {}) {
  if (!command) return { ok: true, skipped: true, command: null, exitCode: 0, stdout: '', stderr: '' };
  const parsed = await parseCommandForExecution(command, trustedApproved);
  if (!parsed.ok) {
    return { ok: false, skipped: false, command, exitCode: null, stdout: '', stderr: parsed.error || '不支持的命令' };
  }
  if (runCommand) {
    const out = await runCommand(parsed.executable, parsed.args, { cwd: workspace, command, signal });
    return { ok: out.exitCode === 0, skipped: false, command, exitCode: out.exitCode, stdout: out.stdout || '', stderr: out.stderr || '' };
  }
  const { exe, args } = await resolveControlledExec(parsed);
  const res = await runProcess(exe, args, {
    cwd: workspace,
    env: { ...process.env, CI: '1' },
    signal,
    timeoutMs,
  });
  return {
    ok: res.exitCode === 0 && res.terminationConfirmed,
    skipped: false,
    command,
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

function attachRestartableHandle(handle, restartFn, localOrigins) {
  const origin = handle.url ? new URL(handle.url).origin : null;
  const allowedOrigins = [...new Set([origin, ...(localOrigins || [])].filter(Boolean))];
  return {
    ...handle,
    allowedOrigins,
    async restart() {
      await handle.stop();
      return restartFn();
    },
  };
}

async function launchFromManifest(workspace, manifest, opts) {
  const { start, healthcheckPath, portEnv } = manifest.commands;
  if (start) {
    const startOne = () => startNativeHttpRuntime({
      workspace,
      startCommand: start,
      healthcheckPath,
      portEnv,
      extraEnv: opts.extraEnv || {},
      allowTrusted: Boolean(opts.trustedApproved),
      timeoutMs: opts.timeoutMs ?? 20_000,
      requestTimeoutMs: opts.requestTimeoutMs ?? 15_000,
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    });
    const rt = await startOne();
    return attachRestartableHandle(rt, startOne, manifest.localOrigins);
  }
  if (manifest.staticDir) {
    const startOne = () => startStaticWebRuntime({ workspace, staticDir: manifest.staticDir });
    const rt = await startOne();
    return attachRestartableHandle(rt, startOne, manifest.localOrigins);
  }
  throw new Error(`项目「${manifest.name}」未声明可启动的 Web 服务命令或静态目录。`);
}

/**
 * Unified ProjectAdapter exposing `inspect / prepare / build / start / verify / package / stop`
 * across legacy zero-dep Node Web, multi-stack profiles, and arbitrary onboarded repositories.
 * @param {any} options
 */
export function createProjectAdapter(options = {}) {
  const workspace = path.resolve(options.workspace || process.cwd());
  let manifest = options.manifest ? normalizeProjectManifest(options.manifest) : null;
  let activeRuntime = null;

  const ensureManifest = async () => {
    if (!manifest) {
      const onboarded = await onboardProject(workspace, { dryRun: false, runCommand: options.runCommand });
      manifest = onboarded.manifest;
    }
    return manifest;
  };

  const isManifestTrusted = current => {
    if (options.trustedApproved === true) return true;
    const trustStore = options.commandTrustStore;
    if (!trustStore) return false;
    const repoKey = options.trustRepoPath || workspace;
    return trustStore.isApproved({ repoPath: repoKey, commands: current.commands }).approved;
  };

  return {
    async inspect() {
      const current = await ensureManifest();
      return { workspace, manifest: current, profile: options.profile ?? null };
    },

    async prepare() {
      const current = await ensureManifest();
      return {
        ready: true,
        mode: current.capabilities.dockerRequired ? 'docker' : 'native',
        manifest: current,
      };
    },

    async build(stepOpts = {}) {
      const current = await ensureManifest();
      return execControlledCommand(workspace, current.commands.build, {
        runCommand: options.runCommand,
        signal: stepOpts.signal ?? options.signal,
        timeoutMs: stepOpts.timeoutMs ?? 120_000,
        trustedApproved: isManifestTrusted(current),
      });
    },

    async start(stepOpts = {}) {
      if (activeRuntime) await activeRuntime.stop();
      if (options.profile) {
        const startOne = () => startRuntimeForProfile({
          profile: options.profile,
          workspace,
          executable: options.executable,
          signal: stepOpts.signal ?? options.signal,
          timeoutMs: stepOpts.timeoutMs ?? 30_000,
          fetchImpl: stepOpts.fetchImpl,
        });
        const rt = await startOne();
        activeRuntime = attachRestartableHandle(rt, startOne, manifest?.localOrigins);
        return activeRuntime;
      }
      const current = await ensureManifest();
      activeRuntime = await launchFromManifest(workspace, current, {
        ...stepOpts,
        trustedApproved: isManifestTrusted(current),
        extraEnv: { ...(options.extraEnv || {}), ...(stepOpts.extraEnv || {}) },
        signal: stepOpts.signal ?? options.signal,
      });
      return activeRuntime;
    },

    async verify(stepOpts = {}) {
      const current = await ensureManifest();
      return execControlledCommand(workspace, current.commands.test, {
        runCommand: options.runCommand,
        signal: stepOpts.signal ?? options.signal,
        timeoutMs: stepOpts.timeoutMs ?? 120_000,
        trustedApproved: isManifestTrusted(current),
      });
    },

    async runE2e(stepOpts = {}) {
      const current = await ensureManifest();
      return execControlledCommand(workspace, current.commands.e2e, {
        runCommand: options.runCommand,
        signal: stepOpts.signal ?? options.signal,
        timeoutMs: stepOpts.timeoutMs ?? 180_000,
        trustedApproved: isManifestTrusted(current),
      });
    },

    async verifyMcp(stepOpts = {}) {
      const current = await ensureManifest();
      return runMcpVerifiers({
        verifiers: current.mcpVerifiers,
        requireUnityBinding: true,
        mcpStore: stepOpts.mcpStore ?? options.mcpStore ?? null,
        resolveServer: stepOpts.resolveServer ?? options.resolveServer ?? null,
        callTool: stepOpts.callMcpTool ?? options.callMcpTool,
        workspace,
        signal: stepOpts.signal ?? options.signal,
        timeoutMs: stepOpts.timeoutMs ?? 60_000,
      });
    },

    async package() {
      const current = await ensureManifest();
      return {
        kind: current.capabilities.gitWorktree ? 'git_branch' : 'build_output',
        artifacts: current.artifacts.length ? current.artifacts : (current.staticDir ? [current.staticDir] : []),
        manifest: current,
      };
    },

    async stop() {
      if (!activeRuntime) return { terminationConfirmed: true, sourceUnchanged: true };
      const rt = activeRuntime;
      activeRuntime = null;
      return rt.stop();
    },
  };
}
