import path from 'node:path';
import os from 'node:os';
import { stat, readFile, realpath } from 'node:fs/promises';
import { probeCodexAccount } from '../../lib/core/codex-provider.mjs';
import { runProcess } from '../../lib/runtime/managed-process.mjs';
import { createCliConfig, cliEnvironment, modelKeys } from './model.mjs';
import {
  discoverCliMetadata,
  findWindowsCodexDesktopExe,
  isValidModelId,
  normalizeEffort,
  parseAgyModelsOutput,
  parseOpenCodeApiModels,
  parseOpenCodeModelsOutput,
  parsePiListModelsOutput,
  supportedEffortsForCli,
  unwrapWindowsCmdShim,
} from './discovery-meta.mjs';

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
        env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'agy', 'bin'),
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
    if (process.platform === 'win32') {
      const unwrapped = unwrapWindowsCmdShim(path.join(root, cmd + '.cmd'));
      if (unwrapped) {
        const resolved = await resolveLaunch(unwrapped);
        if (resolved && (agent.key !== 'codex' || !resolved.prefix.length)) return resolved;
      }
    }
  }
}
async function locatePackageInRoot(agent, root) {
  let fallback;
  let vendor;
  for (const pkg of agent.packages) {
    const launch = await packageEntry(root, agent, pkg);
    if (!launch) continue;
    if (agent.key !== 'codex' || process.platform !== 'win32' || !launch.prefix.length) return { exact: launch };
    fallback ??= launch;
    vendor ??= await npmCodex(root, pkg);
  }
  return { fallback, vendor };
}
async function tryAppxCodex(agent, allowAppxCodex, environment) {
  if (agent.key !== 'codex' || !allowAppxCodex || process.platform !== 'win32') return undefined;
  const appx = await findWindowsCodexDesktopExe(environment);
  return appx ? resolveLaunch(appx) : undefined;
}
async function locate(agent, roots, override, { allowAppxCodex = false, environment = process.env } = {}) {
  if (override !== undefined) return resolveLaunch(override);
  // Only the native Codex executable supports the account and workflow adapter.
  // A global npm wrapper earlier in PATH must not hide it.
  const appxLaunch = await tryAppxCodex(agent, allowAppxCodex, environment);
  if (appxLaunch) return appxLaunch;
  let fallback, vendor;
  for (const root of roots) {
    const direct = await directEntry(agent, root);
    if (direct) return direct;
    const found = await locatePackageInRoot(agent, root);
    if (found.exact) return found.exact;
    fallback ??= found.fallback;
    vendor ??= found.vendor;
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
async function discoverOne(agent, roots, env, allowAppxCodex) {
  const prefix = 'TASKFLOW_' + agent.key.toUpperCase();
  const launch = await locate(agent, roots, env[prefix + '_EXE'], { allowAppxCodex, environment: env });
  if (!launch) return;
  const chosen = env[prefix + '_MODEL']?.trim();
  const model = chosen && isValidModelId(chosen) ? chosen : agent.key + '-default';
  const shim = agent.key === 'copilot' && path.basename(path.dirname(launch.command)) === 'copilot-shim';
  return { ...agent, ...launch, model, modelPinned: Boolean(chosen && isValidModelId(chosen)), shim };
}
export async function discover({ environment = process.env, roots } = {}) {
  const allowAppxCodex = roots === undefined;
  const local = (roots ?? searchRoots(environment)).filter(localAbsolute);
  const found = await Promise.all(agents.map((agent) => discoverOne(agent, local, environment, allowAppxCodex)));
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
async function probeCliVersion(item) {
  if (process.env.NODE_TEST_CONTEXT || item.shim) return null;
  try {
    const run = await runProcess(item.command, [...item.prefix, '--version'], {
      cwd: os.tmpdir(),
      env: cliEnvironment(item.key),
      timeoutMs: 2500,
      maxOutputBytes: 16384,
    });
    if (!run.terminationConfirmed || run.stopReason) return null;
    const line = `${run.stdout}\n${run.stderr}`
      .split(/\r?\n/u)
      .map((s) => s.trim())
      .find((s) => /\d+\.\d+/u.test(s));
    return line ? line.slice(0, 48) : null;
  } catch {
    return null;
  }
}
async function runModelProbe(item, args, opts, parse) {
  try {
    const run = await runProcess(item.command, [...item.prefix, ...args], {
      cwd: os.tmpdir(),
      env: cliEnvironment(item.key),
      ...opts,
    });
    if (run.exitCode === 0 && run.terminationConfirmed && !run.truncated) return parse(run.stdout);
  } catch {
    return [];
  }
  return [];
}

async function probeLiveModels(item, userDefault) {
  if (process.env.NODE_TEST_CONTEXT || item.shim) return [];
  if (item.key === 'pi') {
    return runModelProbe(
      item,
      ['--no-extensions', '--list-models'],
      { timeoutMs: 6000, maxOutputBytes: 256 * 1024 },
      (out) => parsePiListModelsOutput(out, userDefault),
    );
  }
  if (item.key === 'agy') {
    return runModelProbe(item, ['models'], { timeoutMs: 12000, maxOutputBytes: 65536 }, parseAgyModelsOutput);
  }
  if (item.key === 'opencode') {
    const fromApi = await runModelProbe(
      item,
      ['api', 'get', '/api/model'],
      { timeoutMs: 12000, maxOutputBytes: 2 * 1024 * 1024 },
      (out) => parseOpenCodeApiModels(out, userDefault),
    );
    if (fromApi.length) return fromApi;
    return runModelProbe(
      item,
      ['models'],
      { timeoutMs: 12000, maxOutputBytes: 256 * 1024 },
      (out) => parseOpenCodeModelsOutput(out, userDefault),
    );
  }
  return [];
}
function mergeDiscoveredModels(primary, secondary) {
  const byId = new Map();
  for (const m of primary) byId.set(m.id, m);
  for (const m of secondary) {
    if (!byId.has(m.id)) {
      byId.set(m.id, m);
    } else {
      const prev = byId.get(m.id);
      byId.set(m.id, {
        ...prev,
        ...(m.label && (!prev.label || prev.label === prev.id) ? { label: m.label } : {}),
        ...(m.contextK && !prev.contextK ? { contextK: m.contextK } : {}),
        ...(Array.isArray(m.supportedEfforts) ? { supportedEfforts: m.supportedEfforts } : {}),
        ...(m.isUserDefault ? { isUserDefault: true } : {}),
      });
    }
  }
  return [...byId.values()]
    .sort((a, b) => Number(Boolean(b.isUserDefault)) - Number(Boolean(a.isUserDefault)))
    .slice(0, 120);
}
async function resolveCliStatus(item, meta) {
  if (item.key === 'codex') {
    if (item.prefix.length) return 'terminal';
    return (await probeCodexAccount(item.command)) ? 'ready' : 'login';
  }
  if (item.key === 'claude') {
    const cliAuth = await claudeStatus(item);
    return cliAuth === 'unknown' && meta.authReady ? 'ready' : cliAuth;
  }
  if (modelKeys.has(item.key)) return meta.authReady ? 'ready' : 'unknown';
  return 'terminal';
}
async function prepare(item) {
  const meta = process.env.NODE_TEST_CONTEXT
    ? { authReady: false, defaultModel: '', models: [], authNote: '' }
    : discoverCliMetadata(item.key);
  const [version, liveModels, status] = await Promise.all([
    probeCliVersion(item),
    probeLiveModels(item, meta.defaultModel),
    resolveCliStatus(item, meta),
  ]);
  const models = mergeDiscoveredModels(meta.models ?? [], liveModels);
  const resolvedStatus = item.key === 'opencode' && status === 'unknown' && liveModels.length > 0 ? 'ready' : status;
  const defaultModel = item.modelPinned ? item.model : meta.defaultModel || models[0]?.id || item.model;
  return {
    ...item,
    version,
    models,
    defaultModel,
    defaultEffort: meta.defaultEffort || '',
    supportedEfforts: supportedEffortsForCli(item.key),
    authNote: meta.authNote || '',
    status: resolvedStatus,
  };
}
function projectCatalogRow({ id, key, name, commands }, item) {
  const row = item || {};
  const status = row.status || 'missing';
  const model = row.model || '';
  return {
    id,
    key,
    name,
    command: row.shim ? 'VS Code 启动器 · 可能需安装' : commands[0],
    model,
    defaultModel: row.defaultModel || model,
    defaultEffort: row.defaultEffort || '',
    models: Array.isArray(row.models) ? row.models : [],
    supportedEfforts: Array.isArray(row.supportedEfforts) ? row.supportedEfforts : supportedEffortsForCli(key),
    version: row.version || null,
    authNote: row.authNote || '',
    status,
    configured: status === 'ready' || status === 'unknown',
    installed: Boolean(item),
    role: modelKeys.has(key),
  };
}
export function createRegistry({ scan = discover, check = prepare } = {}) {
  let installed = new Map(),
    loading;
  function view() {
    return agents.map((agent) => projectCatalogRow(agent, installed.get(agent.key)));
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
    resolve(id, options = {}) {
      const selected = view().find((x) => x.id === id);
      if (!selected?.configured) throw Error('已绑定的本机 CLI 不可用，请检查安装和登录状态。');
      const launch = requireLaunch(selected.key);
      const requestedModel = typeof options.model === 'string' ? options.model.trim() : '';
      const resolvedModel =
        requestedModel && isValidModelId(requestedModel)
          ? requestedModel
          : launch.key === 'agy' || launch.key === 'opencode' ? selected.defaultModel : launch.model;
      const reasoningEffort = normalizeEffort(options.reasoningEffort);
      return createCliConfig({
        ...launch,
        model: resolvedModel,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });
    },
  };
}
