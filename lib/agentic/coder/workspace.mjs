import { createHash } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { minimalEnv, runProcess } from '../../runtime/managed-process.mjs';
import { validateProjectFiles } from '../../runtime/project-files.mjs';
import { getWebShellFiles } from '../../runtime/web-delivery.mjs';

const SHA1 = /^[a-f0-9]{40}$/u;
export const TEST_FILE_PATTERN = /^tests\/[A-Za-z0-9][A-Za-z0-9_.-]*\.test\.mjs$/u;
const PROTECTED_SHELL_PATHS = new Set(['package.json', 'package-lock.json', 'server.mjs', 'START-HERE.md', '.env.example', '.gitignore']);
const MAX_TOOL_OUTPUT_CHARS = 8000;
const digest = value => createHash('sha256').update(value).digest('hex');

export function computeSourceHash(files, options = {}) {
  return digest(JSON.stringify(validateProjectFiles(files, options)));
}

export function scrubHostPaths(text, workspace) {
  if (typeof text !== 'string' || !text) return '';
  let cleaned = text;
  if (workspace) {
    const posix = workspace.replace(/\\/gu, '/');
    const escapedWin = workspace.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const escapedPosix = posix.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    cleaned = cleaned.replace(new RegExp(`file:///${escapedPosix}/?`, 'giu'), '');
    cleaned = cleaned.replace(new RegExp(`${escapedWin}[\\\\/]?`, 'giu'), '');
    cleaned = cleaned.replace(new RegExp(`${escapedPosix}/?`, 'giu'), '');
  }
  cleaned = cleaned.replace(/[A-Za-z]:\\[^\s"'`)]+/gu, '<host-path>');
  cleaned = cleaned.replace(/file:\/\/\/[A-Za-z]:\/[^\s"'`)]+/gu, '<host-url>');
  return cleaned.length > MAX_TOOL_OUTPUT_CHARS
    ? `${cleaned.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n...(truncated)`
    : cleaned;
}

function hasUnsafePathToken(raw) {
  return raw.includes('\0')
    || raw.includes('\\')
    || /^[A-Za-z]:/u.test(raw)
    || raw.startsWith('/');
}

export function validateWorkspaceDirForTool(rawDir = '') {
  if (rawDir === undefined || rawDir === null || rawDir === '' || rawDir === '.') {
    return { ok: true, dir: '' };
  }
  if (typeof rawDir !== 'string') {
    return { ok: false, error: 'dir must be a relative POSIX directory path inside the workspace.' };
  }
  const trimmed = rawDir.trim().replace(/\/+$/u, '');
  if (!trimmed || trimmed === '.') return { ok: true, dir: '' };
  if (hasUnsafePathToken(trimmed)) {
    return { ok: false, error: `Directory "${rawDir}" escapes workspace boundary or uses an invalid path format.` };
  }
  const parts = trimmed.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || ['.git', '.platform', 'node_modules'].includes(p.toLowerCase()))) {
    return { ok: false, error: `Directory "${rawDir}" escapes workspace boundary or targets a reserved directory.` };
  }
  return { ok: true, dir: trimmed };
}

export function validateFilePathForTool(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, error: 'path must be a non-empty relative POSIX path.' };
  }
  const trimmed = rawPath.trim();
  if (hasUnsafePathToken(trimmed)) {
    return { ok: false, error: `Path "${rawPath}" escapes workspace boundary or uses an invalid path format.` };
  }
  const parts = trimmed.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) {
    return { ok: false, error: `Path "${rawPath}" escapes workspace boundary or contains invalid segments.` };
  }
  const normalized = trimmed;
  if (PROTECTED_SHELL_PATHS.has(normalized) || normalized.startsWith('runtime/') || normalized.startsWith('.platform/') || normalized.startsWith('.git/')) {
    return { ok: false, error: `Path "${normalized}" is platform-owned and read-only. Only write files under src/, public/, tests/, migrations/, docs/, or README.md.` };
  }
  if (normalized.startsWith('tests/') && /\.test\.[cm]?js$/u.test(normalized) && !TEST_FILE_PATTERN.test(normalized)) {
    return { ok: false, error: 'Test files under tests/ must match tests/<name>.test.mjs.' };
  }
  return { ok: true, path: normalized };
}

export function compactCoderMessages(messages, keepRecentMessages = 18, thresholdChars = 120_000) {
  if (!Array.isArray(messages) || messages.length <= keepRecentMessages + 2) return messages;
  const approxChars = messages.reduce((sum, msg) => {
    const contentLen = typeof msg.content === 'string' ? msg.content.length : 0;
    const toolLen = Array.isArray(msg.tool_calls)
      ? msg.tool_calls.reduce((s, c) => s + String(c?.function?.arguments || '').length, 0)
      : 0;
    return sum + contentLen + toolLen;
  }, 0);
  if (approxChars <= thresholdChars) return messages;
  const head = messages.slice(0, 2);
  const tailStart = messages.length - keepRecentMessages;
  const middle = messages.slice(2, tailStart).map(msg => {
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      return {
        ...msg,
        tool_calls: msg.tool_calls.map(call => {
          const argsText = call?.function?.arguments;
          if (call?.function?.name === 'write_file' && typeof argsText === 'string' && argsText.length > 800) {
            let filePath = 'file';
            try { filePath = JSON.parse(argsText)?.path || filePath; } catch { /* ignore */ }
            return {
              ...call,
              function: {
                ...call.function,
                arguments: JSON.stringify({ path: filePath, content: `[omitted earlier write_file body (${argsText.length} chars); use read_file if needed]` }),
              },
            };
          }
          return call;
        }),
      };
    }
    if (msg.role === 'tool' && typeof msg.content === 'string' && msg.content.length > 1200) {
      try {
        const parsed = JSON.parse(msg.content);
        if (parsed && typeof parsed === 'object' && typeof parsed.content === 'string' && parsed.content.length > 600) {
          return {
            ...msg,
            content: JSON.stringify({
              ok: parsed.ok,
              path: parsed.path,
              content: `[omitted earlier read_file body (${parsed.content.length} chars); call read_file again if needed]`,
            }),
          };
        }
      } catch { /* keep non-json */ }
    }
    return msg;
  });
  return [...head, ...middle, ...messages.slice(tailStart)];
}

export async function runCandidateGit(workspace, args, { signal, timeoutMs = 20_000, allowFailure = false } = {}) {
  const env = {
    ...minimalEnv({ PATH: process.env.PATH || '' }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(workspace, '.platform', 'gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  };
  const res = await runProcess('git', [
    '-c', 'core.hooksPath=.platform/no-hooks',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.autocrlf=false',
    '-c', 'core.longpaths=true',
    '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Taskflow',
    '-c', 'user.email=taskflow@localhost',
    ...args,
  ], { cwd: workspace, env, signal, timeoutMs, maxOutputBytes: 512 * 1024 });
  const ok = res.terminationConfirmed && res.exitCode === 0 && !res.stopReason && !res.truncated;
  if (!ok && !allowFailure) {
    throw new Error(`Git 操作失败 (${args[0]}): ${res.stderr || res.stdout || res.stopReason || res.exitCode}`);
  }
  return { ...res, ok };
}

export async function commitCandidateWorkspace({
  workspace,
  files,
  baseCommit = null,
  baseWorkspace = null,
  commitMessage = 'Freeze agentic candidate',
  appendCommit = false,
  signal,
  timeoutMs = 20_000,
}) {
  const shell = await getWebShellFiles();
  const shellPaths = shell.map(file => file.path);
  await mkdir(path.join(workspace, '.platform'), { recursive: true, mode: 0o700 });
  const git = async args => (await runCandidateGit(workspace, args, { signal, timeoutMs })).stdout;
  if (!appendCommit) {
    await git(['init', '--quiet', '--template=', '--object-format=sha1']);
    if (baseCommit && baseWorkspace) {
      await git(['-c', 'protocol.file.allow=always', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--', path.join(baseWorkspace, '.git'), baseCommit]);
      await git(['update-ref', 'HEAD', baseCommit]);
    }
  }
  if (appendCommit) await git(['add', '--update']);
  await git(['--literal-pathspecs', 'add', '--force', '--', ...shellPaths, ...files.map(file => file.path)]);
  await git(['commit', '--quiet', '--allow-empty', '-m', commitMessage]);
  const commit = (await git(['rev-parse', 'HEAD'])).trim();
  if (!SHA1.test(commit)) throw new Error('固定候选缺少有效的 Git 提交哈希。');

  const tree = new Map((await git(['ls-tree', '-rz', '--full-tree', commit])).split('\0').filter(Boolean).map(line => {
    const match = /^100644 blob ([a-f0-9]{40})\t(.+)$/su.exec(line);
    if (!match) throw new Error('候选 Git 树包含非普通文件。');
    return [match[2], match[1]];
  }));
  for (const file of files) {
    const bytes = Buffer.from(file.content);
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (tree.get(file.path) !== blob) throw new Error(`固定 Git 版本与候选文件 ${file.path} 不一致。`);
  }
  return { candidateCommit: commit, shellHash: digest(JSON.stringify(shell)) };
}

export async function cleanupWorkspace(workspace) {
  if (!workspace) return;
  try {
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch { /* ignore */ }
}
