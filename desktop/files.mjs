import path from 'node:path';
import { lstat, readdir, realpath, open } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execute = promisify(execFile);
const denied =
  /^(?:\.git|node_modules|\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.netrc|\.gnupg|\.codex|id_(?:rsa|ed25519)|credentials(?:\..*)?|.*\.(?:pem|pfx|key|p12|kdbx))$/i;
const valid = (part) => part && !denied.test(part) && !/[\\/:*?"<>|\x00-\x1f]/.test(part) && !/[. ]$/.test(part);

async function locate(root, relative) {
  if (!root) throw Error('请先选择本地目录');
  let current = await realpath(root);
  for (const part of relative === '' ? [] : relative.split('/')) {
    if (!valid(part)) throw Error('此路径不允许读取');
    current = path.join(current, part);
    const info = await lstat(current);
    if (info.isSymbolicLink() || path.relative(current, await realpath(current))) throw Error('不跟随链接');
  }
  return current;
}

export async function inspectFolder(root, relative) {
  const files = await readdir(await locate(root, relative), { withFileTypes: true });
  return files
    .filter((item) => valid(item.name) && (item.isDirectory() || item.isFile()))
    .map((item) => ({ name: item.name, folder: item.isDirectory() }))
    .sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name, 'zh'));
}

export async function readText(root, relative) {
  const file = await locate(root, relative);
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024)
    throw Error('仅支持预览 1 MB 以内的普通文本文件');
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (stat.ino !== info.ino || stat.dev !== info.dev) throw Error('文件已变更，请刷新');
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
    const data = buffer.subarray(0, bytesRead);
    if (data.includes(0)) throw Error('不支持二进制文件');
    return data.toString('utf8');
  } finally {
    await handle.close();
  }
}

const gitCommands = new Map([
  ['git status', ['status', '--short', '--branch', '--ignore-submodules=all']],
  ['git log', ['log', '--oneline', '-20', '--no-show-signature']],
  ['git branch', ['branch', '--list']],
  ['git diff', ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', 'HEAD', '--', '.']],
]);
export async function runConsole(root, command) {
  const input = command.trim();
  if (input === 'help') return 'pwd   ls [目录]   cat 文件   git status   git diff   git log   git branch   clear';
  if (!root) throw Error('请先选择本地目录');
  if (input === 'pwd') return root;
  if (input === 'ls' || input.startsWith('ls ')) {
    return (await inspectFolder(root, input.slice(3).trim()))
      .map((f) => f.name + (f.folder ? '/' : ''))
      .join('\n');
  }
  if (input.startsWith('cat ')) return readText(root, input.slice(4).trim());
  const args = gitCommands.get(input);
  if (!args) throw Error('只读终端支持的命令请用 help 查看');
  const cwd = await locate(root, '');
  try {
    const { stdout } = await execute(
      'git',
      [
        '-C',
        cwd,
        '--no-pager',
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.quotePath=false',
        '-c',
        'color.ui=false',
        ...args,
      ],
      { windowsHide: true, timeout: 12000, maxBuffer: 2 * 1024 * 1024 },
    );
    return stdout;
  } catch (error) {
    throw Error(
      error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        ? '输出超过 2 MB，请缩小变更范围'
        : '无法读取 Git 记录，请检查目录和 Git 安装',
    );
  }
}
