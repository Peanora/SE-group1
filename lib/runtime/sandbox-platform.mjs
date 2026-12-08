import { realpathSync } from 'node:fs';
import path from 'node:path';

export const MACOS_SANDBOX_EXECUTABLE = '/usr/bin/sandbox-exec';

export function isSupportedSandboxPlatform(platform = process.platform) {
  return platform === 'win32' || platform === 'darwin';
}

/**
 * Resolve the platform sandbox binary when callers do not pass an explicit value.
 * Explicit empty strings remain empty so callers/tests that disable isolation fail closed.
 */
export function defaultSandboxExecutable(configured = process.env.EXECUTION_SANDBOX_EXE, platform = process.platform) {
  if (configured !== undefined) return configured;
  return platform === 'darwin' ? MACOS_SANDBOX_EXECUTABLE : undefined;
}

function escapeSeatbeltString(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('\n') || value.includes('\r')) {
    throw new Error('macOS Seatbelt 沙盒路径无效。');
  }
  return value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"');
}

function resolveNodePrefix(nodeExecutable) {
  let canonical = nodeExecutable;
  try { canonical = realpathSync(nodeExecutable); } catch { /* Fall back to provided absolute path. */ }
  return path.posix.dirname(path.posix.dirname(canonical.replace(/\\/gu, '/')));
}

/**
 * Strict deny-default Apple Seatbelt profile for isolated Node.js execution on macOS.
 * - Denies all network access (including outbound TCP/UDP/DNS).
 * - Permits read-only access to OS runtimes, Node.js installation prefix, and workspace.
 * - Permits writes strictly to /dev/null, /dev/dtracehelper, and workspace/.platform/tmp
 *   (or the workspace root itself only when writable=true during preflight probe).
 */
export function buildMacosSeatbeltProfile({ workspace, nodeExecutable = process.execPath, writable = false }) {
  if (typeof workspace !== 'string' || !path.posix.isAbsolute(workspace)) throw new Error('执行工作区必须是绝对路径。');
  if (typeof nodeExecutable !== 'string' || !path.posix.isAbsolute(nodeExecutable)) throw new Error('Node.js 运行路径必须是绝对路径。');
  const nodePrefix = resolveNodePrefix(nodeExecutable);
  const tempRoot = path.posix.join(workspace, '.platform', 'tmp');
  const readRoots = [...new Set([
    '/usr',
    '/bin',
    '/sbin',
    '/System',
    '/Library',
    '/opt/homebrew',
    '/private/etc',
    '/private/var/db',
    '/dev',
    nodePrefix,
    workspace,
  ])];
  const writeRoots = writable ? [workspace] : [tempRoot];
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork process-info* signal sysctl-read mach-lookup file-ioctl file-map-executable)',
    '(allow file-read-metadata)',
    '(allow file-read*',
    '  (literal "/")',
    ...readRoots.map(root => `  (subpath "${escapeSeatbeltString(root)}")`),
    ')',
    '(allow file-write*',
    '  (literal "/dev/null")',
    '  (literal "/dev/dtracehelper")',
    ...writeRoots.map(root => `  (subpath "${escapeSeatbeltString(root)}")`),
    ')',
    '(deny network*)',
  ].join('\n');
}
