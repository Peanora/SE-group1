import path from 'node:path';
import { tmpdir } from 'node:os';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createWindowsSandbox } from './windows-sandbox.mjs';
import { installedPython } from './python-installation.mjs';
import { includeSource } from './git-snapshot.mjs';

export const programCommands = ['node', 'node-test', 'node-check', 'python', 'python-test', 'python-check'];
const launcher = new URL('./program-entry.cjs', import.meta.url);

function validateArguments(args) {
  if (
    !Array.isArray(args) ||
    args.length > 40 ||
    args.some((v) => typeof v !== 'string' || v.length > 2000 || v.includes('\0'))
  )
    throw Error('请使用简短的字符串参数数组。');
}

function validateCommand({ command, entry, args, stdin, outputs }, files) {
  if (command === 'discover') {
    if (files.size) throw Error('环境检查不能携带项目内容。');
    return;
  }
  if (!programCommands.includes(command) || !files.has(entry)) throw Error('不是可运行的入口。');
  validateArguments(args);
  if (typeof stdin !== 'string' || Buffer.byteLength(stdin) > 256 * 1024) throw Error('标准输入最多 256 KiB。');
  if (!Array.isArray(outputs) || outputs.length > 24 || outputs.some((p) => !includeSource(p)))
    throw Error('输出路径不合法。');
  if (command.includes('-') && (args.length || stdin || outputs.length))
    throw Error('检查和测试模式不接收程序参数、输入或产物。');
}

async function prepare(workspace, files, command) {
  const runnerFile = path.join(workspace, '.platform', 'runner.cjs');
  const project = path.join(workspace, '.platform', 'tmp', 'project');
  await mkdir(project, { recursive: true });
  await copyFile(launcher, runnerFile);
  if (command === 'node-test')
    await copyFile(
      new URL('./program-tests.cjs', import.meta.url),
      path.join(workspace, '.platform', 'tests.cjs'),
    );
  let total = 0;
  if (files.size > 128) throw Error('执行副本最多包含 128 项。');
  for (const [name, bytes] of files) {
    if (!includeSource(name) || !Buffer.isBuffer(bytes)) throw Error('执行副本包含无效文件。');
    total += bytes.length;
    if (total > 32 * 1024 * 1024) throw Error('执行副本超过 32 MiB，请缩小输入。');
    const dest = path.join(project, name);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, bytes, { flag: 'wx' });
  }
  return runnerFile;
}

function verifyExit(result) {
  if (result.stopReason || result.exitCode !== 0 || result.truncated) {
    if (result.stopReason === 'timeout') throw Error('程序执行超时，未导入结果。');
    if (result.stopReason === 'output_limit' || result.truncated) throw Error('程序输出过多，未导入结果。');
    throw Error('受限执行环境异常，未导入结果。');
  }
}

function generatedFiles(data, outputs) {
  const files = new Map();
  if (data.exitCode === 0) {
    if (!Array.isArray(data.files) || data.files.length !== outputs.length) throw Error('程序输出与声明不符。');
    outputs.forEach((name, i) => {
      const body = Buffer.from(data.files[i], 'base64');
      if (body.toString('base64') !== data.files[i]) throw Error('程序输出损坏。');
      files.set(name, body);
    });
  }
  return files;
}

function unpack(result, command, outputs) {
  verifyExit(result);
  let data;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    throw Error('执行回执格式错误。');
  }
  if (command === 'discover') {
    if (!/^v\d+\.\d+/u.test(data?.node)) throw Error('Node 运行自检未通过。');
    return { node: data.node, python: data.python, packages: data.packages ?? [] };
  }
  if (
    typeof data?.stdout !== 'string' ||
    typeof data.stderr !== 'string' ||
    !(data.exitCode === null || Number.isInteger(data.exitCode))
  )
    throw Error('缺少进程结果。');
  const files = generatedFiles(data, outputs);
  return {
    exitCode: data.exitCode,
    stdout: data.stdout,
    stderr: data.stderr,
    files,
    durationMs: result.durationMs,
  };
}

// A separate OS boundary per attempt, including re-verification. No host exec fallback.
// All untrusted output collection happens inside that boundary, even when a script creates links.
async function execute(workspace, cmd, files, { signal, sandbox, timeoutMs = 20000 }) {
  const { command, outputs } = cmd;
  const includePython = command === 'discover' || command.startsWith('python');
  // Web ZIPs use the same sandbox but do not need the desktop interpreter discovery code.
  const pythonExecutable = includePython && !sandbox ? await installedPython() : undefined;
  const box = sandbox ?? createWindowsSandbox({ pythonExecutable });
  const runnerFile = await prepare(workspace, files, command);
  const env = await box.preflight({ workspace, signal });
  signal?.throwIfAborted();
  const result = await box.run({
    workspace,
    runnerFile,
    signal,
    input: JSON.stringify({ ...cmd, python: pythonExecutable ?? env?.python }),
    timeoutMs,
    maxOutputBytes: 14 * 1024 * 1024,
  });
  if (result.terminationConfirmed !== true)
    throw Object.assign(Error('进程未确认停止，已保留现场并禁止自动重试。'), { reconciliationRequired: true });
  signal?.throwIfAborted();
  return { ...unpack(result, command, outputs), isolation: env?.kind };
}
export async function isolatedProgram(options) {
  const { command, entry, args = [], stdin = '', outputs = [], files = new Map(), signal } = options;
  const cmd = { command, entry, args, stdin, outputs };
  validateCommand(cmd, files);
  signal?.throwIfAborted();
  const root = await realpath(tmpdir());
  const workspace = await mkdtemp(path.join(root, 'tf-program-'));
  let keep = false;
  try {
    return await execute(workspace, cmd, files, options);
  } catch (e) {
    keep = !!e.reconciliationRequired;
    if (e.code && !keep && !signal?.aborted) throw Error('无法准备执行副本，请检查路径、输入大小和本地执行环境。');
    throw e;
  } finally {
    if (!keep && path.dirname(workspace) === root && !path.relative(workspace, await realpath(workspace)))
      await rm(workspace, { recursive: true, force: true, maxRetries: 4 });
  }
}
