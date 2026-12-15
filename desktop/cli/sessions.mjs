import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { cliEnvironment, splitProviderAndModel } from './model.mjs';
import { isValidModelId } from './discovery-meta.mjs';

function size({ cols, rows }) {
  const clamp = (n, lo, hi, def) => (Number.isInteger(n) ? Math.max(lo, Math.min(hi, n)) : def);
  return { cols: clamp(cols, 20, 350, 96), rows: clamp(rows, 5, 150, 32) };
}
function ptyModelArgs(key, model) {
  const chosen = typeof model === 'string' ? model.trim() : '';
  if (!chosen || chosen === key + '-default' || !isValidModelId(chosen)) return [];
  if (key === 'codex') return ['-m', chosen];
  if (key === 'pi') {
    const { provider, modelId } = splitProviderAndModel(chosen);
    return provider ? ['--provider', provider, '--model', modelId] : ['--model', modelId];
  }
  if (['claude', 'gemini', 'opencode', 'agy', 'kimi', 'qwen'].includes(key)) return ['--model', chosen];
  return [];
}
const summary = ({ id, key, dir, code, owner, seq, model }) => ({ id, key, dir, code, owner, seq, ...(model ? { model } : {}) });
export function createSessions(registry, emit) {
  const sessions = new Map();
  function output(row, chunk) {
    if (!sessions.has(row.id)) return;
    row.seq++;
    row.output = (row.output + chunk).slice(-512 * 1024);
    emit({ ...summary(row), chunk });
  }
  function close(row) {
    sessions.delete(row.id);
    if (row.code === null) row.pty.kill();
  }
  async function open(spec) {
    const { owner, dir, key, confirmed, model } = spec;
    if (confirmed !== true || !owner || !dir || !path.isAbsolute(dir)) throw Error('请确认启动目录和本机 CLI。');
    const item = registry.requireLaunch(key);
    const cwd = await realpath(dir);
    if (!(await stat(cwd)).isDirectory()) throw Error('需要项目目录。');
    const { spawn } = await import('node-pty');
    const env = cliEnvironment(key, true);
    const subcommand = { goose: ['session'], kiro: ['chat'] }[key] ?? [];
    const modelArgs = ptyModelArgs(key, model);
    const pty = spawn(item.command, [...item.prefix, ...subcommand, ...modelArgs], {
      cwd,
      env,
      useConptyDll: process.platform === 'win32',
      name: 'xterm-256color',
      ...size(spec),
    });
    const row = {
      owner,
      dir,
      id: randomUUID(),
      key,
      model: modelArgs.length ? String(model).trim() : '',
      pty,
      output: '',
      seq: 0,
      code: null,
    };
    sessions.set(row.id, row);
    pty.onData((data) => output(row, data));
    pty.onExit(({ exitCode }) => {
      // node-pty 1.1.0 leaves the Windows pipe worker alive on natural exit.
      // Don't call kill() after exit, as the OS may already have reused the PID.
      if (process.platform === 'win32') {
        pty._agent?.inSocket?.destroy();
        pty._agent?._conoutSocketWorker?.dispose();
      }
      row.code = exitCode ?? -1;
      row.pty = null;
      output(row, '');
    });
    return summary(row);
  }
  function access(owner, id, op, p = {}) {
    const row = sessions.get(id);
    if (!row || row.owner !== owner) throw Error('当前项目没有此终端会话。');
    if (op === 'snapshot') return { ...summary(row), output: row.output };
    if (op === 'close') return close(row);
    if (row.code !== null) throw Error('CLI 已退出。');
    if (op === 'resize') {
      const { cols, rows } = size(p);
      return row.pty.resize(cols, rows);
    }
    if (op === 'input' && typeof p.text === 'string' && p.text.length <= 65536) return row.pty.write(p.text);
    throw Error('无效的终端请求。');
  }
  function list(owner) {
    return [...sessions.values()].filter((row) => row.owner === owner).map(summary);
  }
  function inherit(owner) {
    for (const row of sessions.values()) if (row.owner === '_new') row.owner = owner;
  }
  function shutdown() {
    for (const row of sessions.values()) close(row);
  }
  const running = () => [...sessions.values()].some((row) => row.code === null);
  return { list, inherit, open, access, shutdown, running };
}
