import path from 'node:path';
import { lstat, readdir, realpath, open } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execute = promisify(execFile);
const denied =
  /^(?:\.git|node_modules|\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.netrc|\.gnupg|\.codex|id_(?:rsa|ed25519)|credentials(?:\..*)?|.*\.(?:pem|pfx|key|p12|kdbx))$/i;
const valid = (part) => part && !denied.test(part) && !/[\\/:*?"<>|\x00-\x1f]/.test(part) && !/[. ]$/.test(part);

export async function locate(root, relative) {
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

const IMAGE_MIMES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
  ['.ico', 'image/x-icon'],
  ['.bmp', 'image/bmp'],
  ['.avif', 'image/avif'],
]);

const MEDIA_MIMES = new Map([
  ['.mp3', { kind: 'audio', mime: 'audio/mpeg' }],
  ['.wav', { kind: 'audio', mime: 'audio/wav' }],
  ['.ogg', { kind: 'audio', mime: 'audio/ogg' }],
  ['.m4a', { kind: 'audio', mime: 'audio/mp4' }],
  ['.mp4', { kind: 'video', mime: 'video/mp4' }],
  ['.webm', { kind: 'video', mime: 'video/webm' }],
]);

function parseDelimitedPreview(text, delimiter) {
  const rows = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter((line) => line.length > 0);
  for (const line of lines.slice(0, 160)) {
    const cells = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') {
          quoted = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        quoted = true;
      } else if (ch === delimiter) {
        cells.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    cells.push(cur);
    rows.push(cells.slice(0, 32));
  }
  return { rows, totalLines: lines.length };
}

function formatTextAsset(ext, relative, text, size) {
  if (ext === '.html' || ext === '.htm') return { kind: 'html', text, size };
  if (ext === '.md' || ext === '.mdx' || ext === '.markdown') return { kind: 'markdown', text, size };
  if (ext === '.json') return { kind: 'json', text, size };
  if (ext === '.csv' || ext === '.tsv') {
    const parsed = parseDelimitedPreview(text, ext === '.tsv' ? '\t' : ',');
    return {
      kind: 'table',
      text,
      size,
      truncated: parsed.totalLines > 160,
      sheets: [{ name: path.basename(relative), rows: parsed.rows, count: parsed.totalLines }],
    };
  }
  return { kind: 'code', ext, text, size };
}

function formatBinaryOrTextAsset(ext, relative, data) {
  const size = data.length;
  const imgMime = IMAGE_MIMES.get(ext);
  if (imgMime) {
    const dataUrl = `data:${imgMime};base64,${data.toString('base64')}`;
    return ext === '.svg'
      ? { kind: 'image', mime: imgMime, size, dataUrl, text: data.toString('utf8') }
      : { kind: 'image', mime: imgMime, size, dataUrl };
  }
  if (ext === '.pdf') {
    return { kind: 'pdf', mime: 'application/pdf', size, dataUrl: `data:application/pdf;base64,${data.toString('base64')}` };
  }
  const media = MEDIA_MIMES.get(ext);
  if (media) {
    return { kind: media.kind, mime: media.mime, size, dataUrl: `data:${media.mime};base64,${data.toString('base64')}` };
  }
  if (data.includes(0)) {
    return { kind: 'binary', ext, size, note: '二进制文件，暂不支持直接文本预览' };
  }
  return formatTextAsset(ext, relative, data.toString('utf8'), size);
}

export async function readAsset(root, relative) {
  const file = await locate(root, relative);
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1) throw Error('不支持预览此文件');
  const ext = path.extname(relative).toLowerCase();
  const isRichBinary = IMAGE_MIMES.has(ext) || MEDIA_MIMES.has(ext) || ext === '.pdf';
  const maxSize = isRichBinary ? 8 * 1024 * 1024 : 2 * 1024 * 1024;
  if (info.size > maxSize) {
    return { kind: 'binary', ext, size: info.size, note: `文件超过预览上限 (${(info.size / (1024 * 1024)).toFixed(1)} MB)` };
  }
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (stat.ino !== info.ino || stat.dev !== info.dev) throw Error('文件已变更，请刷新');
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
    return formatBinaryOrTextAsset(ext, relative, buffer.subarray(0, bytesRead));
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

function execGit(cwd, args) {
  return execute(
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
}

function classifyGitFailure(error) {
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return { state: 'error', message: '输出超过 2 MB，请缩小变更范围' };
  }
  if (error?.code === 'ENOENT') {
    return { state: 'no-git', message: '未检测到本机 Git，请安装 Git 后重试' };
  }
  const detail = String(error?.stderr || error?.message || '');
  if (/not a git repository/i.test(detail)) {
    return { state: 'not-repo', message: '当前目录不是 Git 仓库（未找到 .git）' };
  }
  if (/dubious ownership/i.test(detail)) {
    return { state: 'error', message: 'Git 拒绝读取此目录（目录所有权校验未通过，请配置 safe.directory）' };
  }
  return { state: 'error', message: '无法读取 Git 记录，请检查目录权限与 Git 状态' };
}

async function readGitPatch(cwd) {
  try {
    await execGit(cwd, ['rev-parse', '--verify', 'HEAD']);
    const { stdout } = await execGit(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', 'HEAD', '--', '.']);
    return stdout;
  } catch {
    const [staged, unstaged] = await Promise.all([
      execGit(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--cached', '--', '.']).then((r) => r.stdout, () => ''),
      execGit(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--', '.']).then((r) => r.stdout, () => ''),
    ]);
    return [staged, unstaged].filter(Boolean).join('\n');
  }
}

export async function inspectGitChanges(root) {
  const cwd = await locate(root, '');
  try {
    await execGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  } catch (error) {
    return classifyGitFailure(error);
  }
  try {
    const [{ stdout: statusOut }, patch] = await Promise.all([
      execGit(cwd, ['status', '--short', '--branch', '--ignore-submodules=all']),
      readGitPatch(cwd),
    ]);
    const lines = statusOut.replace(/\r\n/g, '\n').split('\n').filter(Boolean);
    const branchLine = lines[0]?.startsWith('## ') ? lines.shift().slice(3).trim() : '';
    const untracked = lines.filter((l) => l.startsWith('?? ')).map((l) => l.slice(3).trim());
    return { state: 'ok', branch: branchLine, statusLines: lines, untracked, patch };
  } catch (error) {
    return classifyGitFailure(error);
  }
}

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
    if (input === 'git diff') {
      await execGit(cwd, ['rev-parse', '--is-inside-work-tree']);
      return await readGitPatch(cwd);
    }
    const { stdout } = await execGit(cwd, args);
    return stdout;
  } catch (error) {
    throw Error(classifyGitFailure(error).message);
  }
}
