import path from 'node:path';
import os from 'node:os';
import { stat, readFile, realpath } from 'node:fs/promises';
import { probeCodexAccount } from '../../lib/core/codex-provider.mjs';
import { runProcess } from '../../lib/runtime/managed-process.mjs';
import { createCliConfig, cliEnvironment, modelKeys } from './model.mjs';

const entry = (key, name, commands = [key], packages = []) => ({
  key,
  name,
  commands,
  packages,
  id: key === 'codex' ? 'codex-local' : 'cli-' + key,
});
export const agents = [
  entry('codex', 'Codex', ['codex'], ['@openai/codex']),
  entry('claude', 'Claude Code', ['claude'], ['@anthropic-ai/claude-code']),
  entry('pi', 'Pi', ['pi'], ['@mariozechner/pi-coding-agent', '@earendil-works/pi-coding-agent']),
  entry('opencode', 'OpenCode', ['opencode'], ['opencode-ai', '@opencode/cli']),
  entry('gemini', 'Gemini CLI', ['gemini'], ['@google/gemini-cli']),
  entry('cursor', 'Cursor Agent', ['cursor-agent', 'agent']),
  entry('agy', 'Antigravity', ['agy']),
  entry('kimi', 'Kimi Code CLI', ['kimi', 'kimi-code']),
  entry('hermes', 'Hermes Agent'),
  entry('copilot', 'GitHub Copilot', ['copilot'], ['@github/copilot']),
  entry('qwen', 'Qwen Code', ['qwen'], ['@qwen-code/qwen-code']),
  entry('droid', 'Factory Droid'),
  entry('aider', 'Aider'),
  entry('amp', 'Amp', ['amp'], ['@sourcegraph/amp']),
  entry('cline', 'Cline', ['cline'], ['cline']),
  entry('goose', 'Goose'),
  entry('kiro', 'Kiro CLI', ['kiro-cli']),
];

function searchRoots(env) {
  const home = os.homedir();
  return [
    ...new Set([
      ...(env.PATH ?? '').split(path.delimiter).map((s) => s.trim().replace(/^"|"$/gu, '')),
      path.join(home, '.local', 'bin'),
      path.join(home, '.opencode', 'bin'),
      path.join(home, '.factory', 'bin'),
      path.join(home, '.antigravity', 'bin'),
      path.join(home, '.cursor', 'bin'),
      path.join(home, '.hermes', 'hermes-agent', '.venv', 'Scripts'),
      ...[
        env.APPDATA && path.join(env.APPDATA, 'npm'),
        env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'),
      ].filter(Boolean),
    ]),
  ];
}
const localAbsolute = (file) =>
  typeof file === 'string' && path.isAbsolute(file) && !/^[/\\]{2}/u.test(file) && !file.includes('\0');
async function regular(file) {
  if (!localAbsolute(file)) return false;
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}
async function resolveLaunch(file) {
  if (!(await regular(file))) return;
  if (/\.[cm]?js$/iu.test(file)) return { command: process.execPath, prefix: [file] };
  if (process.platform === 'win32' ? !/\.exe$/iu.test(file) : /\.(?:bat|cmd|ps1)$/iu.test(file)) return;
  return { command: file, prefix: [] };
}
async function packageEntry(folder, agent, pkg) {
  const base = path.join(folder, 'node_modules', pkg);
  try {
    const manifest = JSON.parse(await readFile(path.join(base, 'package.json'), 'utf8'));
    if (manifest.name !== pkg) return;
    const bin =
      typeof manifest.bin === 'string' ? manifest.bin : agent.commands.map((n) => manifest.bin?.[n]).find(Boolean);
    if (!bin) return;
    const file = await realpath(path.resolve(base, bin));
    const relative = path.relative(await realpath(base), file);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return;
    return resolveLaunch(file);
  } catch {
    return undefined;
  }
}

async function directEntry(agent, root) {
  for (const cmd of agent.commands) {
    if (cmd === 'agent' && !/cursor/i.test(root)) continue;
    const launch = await resolveLaunch(path.join(root, cmd + (process.platform === 'win32' ? '.exe' : '')));
    if (launch) return launch;
  }
}
async function locate(agent, roots, override) {
  if (override !== undefined) return resolveLaunch(override);
  // Only the native Codex executable supports the account and workflow adapter.
  // A global npm wrapper earlier in PATH must not hide it.
  let fallback, vendor;
  for (const root of roots) {
    const direct = await directEntry(agent, root);
    if (direct) return direct;
    for (const pkg of agent.packages) {
      const launch = await packageEntry(root, agent, pkg);
      if (!launch) continue;
      if (agent.key !== 'codex' || process.platform !== 'win32' || !launch.prefix.length) return launch;
      fallback ??= launch;
      vendor ??= await npmCodex(root, pkg);
    }
  }
  return vendor ?? fallback;
}
async function npmCodex(root, pkg) {
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
  if (!arch) return;
  const modules = path.join(root, 'node_modules');
  const main = path.join(modules, pkg);
  const native = '@openai/codex-win32-' + process.arch;
  for (const base of [main, path.join(main, 'node_modules', native), path.join(modules, native)]) {
    const binary = path.join(base, 'vendor', arch + '-pc-windows-msvc', 'codex', 'codex.exe');
    const launch = await resolveLaunch(binary);
    if (launch) return launch;
  }
}
async function discoverOne(agent, roots, env) {
  const prefix = 'TASKFLOW_' + agent.key.toUpperCase();
  const launch = await locate(agent, roots, env[prefix + '_EXE']);
  if (!launch) return;
  const chosen = env[prefix + '_MODEL']?.trim();
  const model = chosen && /^[a-z0-9][a-z0-9._:/-]{0,198}$/iu.test(chosen) ? chosen : agent.key + '-default';
  const shim = agent.key === 'copilot' && path.basename(path.dirname(launch.command)) === 'copilot-shim';
  return { ...agent, ...launch, model, shim };
}
export async function discover({ environment = process.env, roots = searchRoots(environment) } = {}) {
  const local = roots.filter(localAbsolute);
  const found = await Promise.all(agents.map((agent) => discoverOne(agent, local, environment)));
  return found.filter(Boolean);
}
async function claudeStatus(item) {
  try {
    const run = await runProcess(item.command, [...item.prefix, 'auth', 'status', '--json'], {
      cwd: os.tmpdir(),
      env: cliEnvironment('claude'),
      timeoutMs: 5000,
      maxOutputBytes: 65536,
    });
    if (run.truncated || !run.terminationConfirmed) return 'unknown';
    const login = JSON.parse(run.stdout).loggedIn;
    if (typeof login === 'boolean') return login && run.exitCode === 0 ? 'ready' : 'login';
  } catch {
    /* Older CLI versions may not have auth status. */
  }
  return 'unknown';
}
async function prepare(item) {
  if (item.key === 'codex') {
    if (item.prefix.length) return { ...item, status: 'terminal' };
    return { ...item, status: (await probeCodexAccount(item.command)) ? 'ready' : 'login' };
  }
  if (item.key === 'claude') return { ...item, status: await claudeStatus(item) };
  return { ...item, status: modelKeys.has(item.key) ? 'unknown' : 'terminal' };
}
export function createRegistry({ scan = discover, check = prepare } = {}) {
  let installed = new Map(),
    loading;
  function view() {
    return agents.map(({ id, key, name, commands }) => {
      const item = installed.get(key);
      const status = item?.status ?? 'missing';
      const configured = status === 'ready' || status === 'unknown';
      return {
        id,
        key,
        name,
        command: item?.shim ? 'VS Code 启动器 · 可能需安装' : commands[0],
        model: item?.model ?? '',
        status,
        configured,
        installed: Boolean(item),
        role: modelKeys.has(key),
      };
    });
  }
  async function refresh() {
    const results = await Promise.all((await scan()).map(check));
    installed = new Map(results.map((item) => [item.key, item]));
    return view();
  }
  function requireLaunch(key) {
    const item = installed.get(key);
    if (!item) throw Error('本机 CLI 不可用，请检查安装路径并重新检测。');
    return item;
  }
  return {
    view,
    requireLaunch,
    refresh: () =>
      (loading ??= refresh().finally(() => {
        loading = undefined;
      })),
    resolve(id) {
      const selected = view().find((x) => x.id === id);
      if (!selected?.configured) throw Error('已绑定的本机 CLI 不可用，请检查安装和登录状态。');
      return createCliConfig(requireLaunch(selected.key));
    },
  };
}
