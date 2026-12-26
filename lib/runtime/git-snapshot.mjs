import { execFile } from 'node:child_process';
import path from 'node:path';
import { GIT_COMMIT_SHA_RE } from '../core/contracts.mjs';

// Keep host credentials, repository metadata, instructions and build caches out
// of the agent's copy. The original workspace is never an agent writable root.
export const privateName = /^(?:\.platform|AGENTS(?:\.override)?\.md|\.mcp\.json|\.git|\.codex|\.gemini|\.antigravity|\.opencode|opencode\.jsonc?|\.agent|GEMINI\.md|\.agents|\.claude|\.taskflow(?:-.*)?|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.ssh|\.aws|\.azure|\.kube|credentials(?:\..*)?|auth\.json|id_(?:rsa|ed25519).*|.*\.(?:pem|pfx|key|p12))$/iu;
export const cacheName = /^(?:node_modules|\.cache|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox|\.venv|__pycache__|coverage|dist|target|\.next|\.turbo|\.gradle|obj|ExternalAssets|Library|Temp|Logs|UserSettings|\.vs|\.utmp|\.godot|DerivedDataCache|Intermediate|Saved|Binaries)$/iu;
export const unsafeName = /[\\:\u0000-\u001f]|[. ]$|^(?:nul|aux|prn|con|com\d|lpt\d)(?:\.|$)/iu;
export function includeSource(rel) {
  if (typeof rel !== 'string' || rel.split('/').length > 64) throw Error('只读快照路径无效。');
  for (const name of rel.split('/')) {
    if (!name || unsafeName.test(name)) throw Error('只读快照路径无效。');
    if (privateName.test(name) || cacheName.test(name)) return false;
  }
  return true;
}

function gitBytes(cwd, args, input, signal, maxBuffer) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['--no-replace-objects', ...args], {
      cwd, encoding: 'buffer', timeout: 30_000, maxBuffer, windowsHide: true, signal,
    }, (error, stdout) => error ? reject(new Error('无法读取指定的 Git 快照。')) : resolve(stdout));
    child.stdin.on('error', reject);
    child.stdin.end(input);
  });
}

function includeSnapshotEntry(entry, include) {
  return entry && !/(?:^|\/)ExternalAssets\//iu.test(entry[4]) && include(entry[4]);
}

// Resolve blobs from a commit only. Do not run checkout filters or touch the user's working files.
export async function readGitSnapshot({ repoPath, commit, signal, include, maxBytes = 64 * 1024 * 1024, maxFiles = 10000 }) {
  if (!path.isAbsolute(repoPath) || !GIT_COMMIT_SHA_RE.test(commit)) throw Error('缺少固定版本的 Git 快照。');
  const tree = await gitBytes(repoPath, ['ls-tree', '-rlz', '--full-tree', commit], '', signal, 8 * 1024 * 1024);
  const entries = [];
  let bytes = 0;
  for (const row of tree.toString('utf8').split('\0')) {
    const entry = /^(100644|100755) blob ([a-f0-9]+) +(\d+)\t(.+)$/su.exec(row);
    if (!includeSnapshotEntry(entry, include)) continue;
    bytes += Number(entry[3]);
    if (bytes > maxBytes || entries.length >= maxFiles) throw Error('Git 快照过大，请缩小项目范围。');
    entries.push({ id: entry[2], size: Number(entry[3]), name: entry[4] });
  }
  if (!entries.length) return new Map();
  const input = entries.map(entry => entry.id + '\n').join('');
  const batch = await gitBytes(repoPath, ['cat-file', '--batch'], input, signal, bytes + entries.length * 100);
  let offset = 0;
  const files = new Map();
  for (const { name, size, id } of entries) {
    const end = batch.indexOf(10, offset);
    if (end < 0 || batch.toString('ascii', offset, end) !== id + ' blob ' + size || batch[end + 1 + size] !== 10) {
      throw Error('Git 快照内容与版本索引不一致。');
    }
    files.set(name, batch.subarray(end + 1, end + 1 + size));
    offset = end + 2 + size;
  }
  return files;
}
