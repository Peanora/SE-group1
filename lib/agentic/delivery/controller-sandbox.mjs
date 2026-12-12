import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { defaultSandboxExecutable } from '../../runtime/sandbox-platform.mjs';

function registeredCli() {
  if (!process.env.SystemRoot) return null;
  // Ask Windows for the installed package. No command or path comes from
  // user requirements, application code, HTTP input, or the candidate.
  const powershell = path.win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const folder = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-AppxPackage -Name OpenAI.Codex | Where-Object { $_.PublisherId -eq '2p2nqsd0c76g0' } | Select-Object -First 1 -ExpandProperty InstallLocation"],
    { windowsHide: true, timeout: 6000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return folder ? path.win32.join(folder, 'app', 'resources', 'codex.exe') : null;
  } catch { return null; }
}

function packageArchitecture(exe, root) {
  if (!root || !exe || !path.win32.isAbsolute(exe)) return null;
  const relative = path.win32.relative(path.win32.join(root, 'WindowsApps'), exe);
  const pattern = /^OpenAI\.Codex_\d+\.\d+\.\d+\.\d+_(x64|arm64)__2p2nqsd0c76g0\\app\\resources\\codex\.exe$/iu;
  return pattern.exec(relative)?.[1].toLowerCase() ?? null;
}

// Only follow a version change within the same known package. Empty, custom,
// working or unsupported paths keep their original behavior, including refusal.
export function controllerSandbox(configured = defaultSandboxExecutable(), {
  platform = process.platform, programFiles = process.env.ProgramFiles,
  appCli = process.env.CODEX_APP_RUNTIME_CLI_PATH, exists = existsSync, locate = registeredCli,
} = {}) {
  if (platform !== 'win32' || !configured || exists(configured)) return configured;
  const arch = packageArchitecture(configured, programFiles);
  if (!arch) return configured;
  const valid = value => packageArchitecture(value, programFiles) === arch && exists(value);
  if (valid(appCli)) return appCli;
  const registered = locate();
  return valid(registered) ? registered : configured;
}
